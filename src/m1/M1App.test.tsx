import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { VerificationReport } from "./coreProxy";
import type { AuthPort } from "@/ports/auth";
import { DeviceCertError } from "@/ports/deviceCert";
import type {
  DeviceStatusPort,
  DeviceStatusRequest as NativeDeviceStatusRequest
} from "@/ports/deviceCert";
import type { DeviceStatusRequest, DevicesPort } from "@/ports/devices";
import type { EvoluDeps } from "@evolu/common";
import type { SyncState } from "@evolu/common/local-first";
import { createWebFilePort } from "@/platform/filePorts";
import {
  M1App,
  RecoveryKeyReveal,
  WORKSPACE_FOLDER_PICKER_COMMAND,
  createWorkspaceFolderPicker,
  parseWorkspaceFolderChoice,
  resolveBillingPort,
  resolveWorkspaceOpen,
  type M1AppPorts
} from "./M1App";
import {
  OPEN_EXTERNAL_PATH_COMMAND,
  OPEN_PICKED_URI_COMMAND,
  PICK_DOCUMENT_URI_COMMAND
} from "@/adapters/native/workspaceOpen";
import { M1Chat } from "./M1Chat";
import type {
  ControlPort,
  M1ChatControl,
  NativeControlBridge,
  WebControlPortOptions
} from "./remoteControl";
import type { ControlIdentityValueStore } from "./control/identity";
import { APP_ORIGIN } from "@/config/domains";
import type { RecoverySaveOutcome } from "./M1App";
import type { ExportFile } from "./export";
import { clearToken } from "./token";
import {
  accountSecretKey,
  createAccountSecretStore,
  createMemoryAccountSecretKeyValueStore,
  newLinkedAccountSecretRecord,
  type AccountSecretKeyValueStore,
  type AccountSecretRecord
} from "./accountSecretStore";
import {
  ENVELOPE_VERSION,
  deriveLocator,
  deriveTinfoilCacheSecret,
  encodeRecoveryKey,
  formatRecoveryKey,
  sealEnvelope,
  toBase64Url
} from "./accountSecret";
import { createM1Owner } from "./owner";
import type { M1EvoluRuntime } from "./evoluRuntime";
import type { DeviceRow } from "./evoluSchema";
import {
  base64UrlDecode,
  createDeviceKeyRecord,
  deviceKeyStorageKey,
  loadOrCreateDeviceKey
} from "./device";
import { DEVICE_BASELINE_VERSION, saveDeviceBaseline } from "./deviceBaseline";
import type { M1Connection } from "./inference";
import type { ConversationHistoryRepository } from "./evoluConversations";
import type { MemoryRecord } from "./memory/types";
import { EnvelopeClientError, type EnvelopeCandidate, type EnvelopeClient } from "./envelopeClient";
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { LinkClientError, type LinkClient, type LinkStatusResult } from "./link/client";
import { isAddDeviceAvailable } from "./link/addDeviceEntry";
import {
  formatLinkCode,
  deriveLinkKeyV2,
  linkJoinProof,
  linkKeyConfirm,
  linkPresenterConfirm,
  prepareLinkSecretV2,
  releaseLinkSecret
} from "./link/protocol";
import { pairInstructions, QR_REVEAL_WARNING } from "./link/pairing";
import { concatBytes } from "./relayAuth";
import { fakeDeviceCert } from "./fixtures/deviceCert";
import { createFakeWorkspaceAccess, WorkspaceAccessError } from "./workspaceAccess";

const CODE_DIGEST = "ab".repeat(32);
const fixtureReport = {
  metadata: { verifiedAt: "2026-11-27T13:00:00.000Z", host: "inference.tinfoil.sh" },
  steps: [
    { layer: "envelope", status: "passed" },
    { layer: "provenance", status: "passed" },
    { layer: "quote", status: "passed" },
    { layer: "policy", status: "passed" }
  ],
  verifiedFacts: {},
  toJSON: () => ({
    schema_version: 1,
    steps: [
      { layer: "envelope", status: "passed" },
      { layer: "provenance", status: "passed" },
      { layer: "quote", status: "passed" },
      { layer: "policy", status: "passed" }
    ],
    verified_facts: {
      config_repo: "tinfoilsh/confidential-model-router",
      code_digest: CODE_DIGEST,
      code_measurement: { platform: "sev-snp", launch: "cd".repeat(48) },
      enclave_measurement: { platform: "sev-snp", launch: "ef".repeat(48) },
      crypto_material: [
        { id: "hpke", format: "application/vnd.tinfoil.key.x25519-hpke.v1", data: "12".repeat(32) },
        { id: "tls", format: "application/vnd.tinfoil.key.spki-sha256.v1", data: "34".repeat(32) }
      ],
      freshness_expires_at: "2099-01-01T00:00:00.000Z"
    },
    metadata: {
      verified_at: "2026-11-27T13:00:00.000Z",
      verifier: { name: "@tinfoilsh/verifier", version: "2.0.0-rc.6" },
      host: "inference.tinfoil.sh"
    }
  })
} as unknown as VerificationReport;

const connection = {
  client: {
    baseURL: "http://localhost:8080/",
    ensureVerified: async () => fixtureReport,
    fetch: async () => new Response("{}", { status: 200 }),
    close: async () => {}
  },
  host: "inference.tinfoil.sh",
  baseURL: "http://localhost:8080/",
  proxyUrl: "http://localhost:8080/",
  report: fixtureReport
} as unknown as M1Connection;

const fixtureStream: NonNullable<M1AppPorts["streamChat"]> = async (_client, _context, model) => ({
  text: "fixture",
  model
});

type StreamOptions = NonNullable<Parameters<NonNullable<M1AppPorts["streamChat"]>>[3]>;

function capturingStream(captured: StreamOptions[]): NonNullable<M1AppPorts["streamChat"]> {
  return async (_client, _context, model, options) => {
    options?.onRequestStarted?.();
    captured.push(options ?? {});
    return { text: "fixture", model };
  };
}

function fixedBytes(fill: number): Uint8Array {
  return new Uint8Array(32).fill(fill);
}

const RECOVERY_KEY = fixedBytes(3);
const ACCOUNT_SECRET = fixedBytes(7);
const RECOVERY_KEY_TEXT = encodeRecoveryKey(RECOVERY_KEY);

const FIXED_ENVELOPE = sealEnvelope(
  {
    accountSecret: ACCOUNT_SECRET,
    recoveryKey: RECOVERY_KEY,
    salt: fixedBytes(11).slice(0, 16),
    nonce: fixedBytes(13).slice(0, 24)
  },
  (length) => new Uint8Array(length).fill(17)
);
const FIXED_LOCATOR = deriveLocator(RECOVERY_KEY);

function recordFor(
  userId: string,
  accountSecret: Uint8Array,
  options: {
    readonly acknowledged?: boolean;
    readonly locator?: string;
    readonly pinnedEnvelopeVersion?: number;
  } = {}
): AccountSecretRecord {
  return {
    userId,
    accountSecret: toBase64Url(accountSecret),
    locator: options.locator ?? FIXED_LOCATOR,
    envelopeVersion: ENVELOPE_VERSION,
    pinnedEnvelopeVersion: options.pinnedEnvelopeVersion ?? ENVELOPE_VERSION,
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: options.acknowledged === false ? null : "2026-11-28T12:00:00.000Z"
  };
}

function memoryEnvelopeClient(
  initial: readonly { locator: string; bytes: Uint8Array; version: number }[] = [],
  options: {
    readonly failPuts?: number;
    readonly partialPuts?: number;
    readonly scopeDeletedPuts?: number;
  } = {}
): EnvelopeClient & {
  readonly records: Map<string, { bytes: Uint8Array; version: number }>;
  readonly puts: number;
  readonly putScopes: string[];
} {
  const records = new Map<string, { bytes: Uint8Array; version: number }>();
  for (const entry of initial) {
    records.set(entry.locator, { bytes: entry.bytes, version: entry.version });
  }
  let puts = 0;
  const putScopes: string[] = [];
  let remainingFailures = options.failPuts ?? 0;
  let remainingPartial = options.partialPuts ?? 0;
  let remainingScopeDeleted = options.scopeDeletedPuts ?? 0;
  const client = {
    bases: ["test"],
    pendingBases: [],
    records,
    putScopes,
    get puts() {
      return puts;
    },
    async put(locator: string, envelope: Uint8Array, version: number, scope?: string) {
      puts += 1;
      if (scope !== undefined) putScopes.push(scope);
      if (remainingScopeDeleted > 0) {
        remainingScopeDeleted -= 1;
        throw new EnvelopeClientError("scope-deleted", "workspace scope deleted", 410);
      }
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new EnvelopeClientError("unavailable", "envelope service unavailable", 503);
      }
      records.set(locator, { bytes: Uint8Array.from(envelope), version });
      if (remainingPartial > 0) {
        remainingPartial -= 1;
        return {
          version,
          created: true,
          partial: true,
          failedBases: ["https://envelope-b.example"]
        };
      }
      return { version, created: true };
    },
    async getCandidates(locator: string): Promise<EnvelopeCandidate[]> {
      const stored = records.get(locator);
      return stored === undefined
        ? []
        : [{ base: "test", bytes: stored.bytes, version: stored.version }];
    },
    async get(locator: string) {
      const candidates = await client.getCandidates(locator);
      return candidates[0] ?? null;
    },
    async delete(locator: string) {
      records.delete(locator);
    }
  };
  return client;
}

function entitlementToken(sub: string): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub,
    scope: "chat"
  })}.c2lnbmF0dXJl`;
}

function accountAuth(initial: string | null, emails: Record<string, string>): AuthPort {
  let current = initial;
  return {
    getSession: async () => (current === null ? null : { userId: current, entitled: true }),
    mintToken: async () => {
      if (current === null) throw new Error("signed out");
      return entitlementToken(current);
    },
    signIn: async ({ email }) => {
      const id = emails[email];
      if (id === undefined) throw new Error("unknown account");
      current = id;
    },
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {
      current = null;
    }
  };
}

function fakeRepository(): ConversationHistoryRepository {
  const snapshot: [] = [];
  const projects: [] = [];
  return {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    appendMessage: async () => {},
    branchConversation: async () => {},
    removeMessage: async () => {},
    deleteConversation: async () => {},
    renameConversation: async () => {},
    setConversationModel: async () => {},
    setConversationPinned: async () => {},
    setConversationArchived: async () => {},
    getProjects: () => projects,
    createProject: async () => "project",
    renameProject: async () => {},
    setProjectInstructions: async () => {},
    deleteProject: async () => {},
    setConversationProject: async () => {},
    clearAll: async () => {},
    dispose: () => {}
  };
}

function fakeMemoryRepository(): M1EvoluRuntime["memoryRepository"] {
  const snapshot: readonly never[] = [];
  return {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    create: async () => "memory",
    update: async () => {},
    remove: async () => {},
    clear: async () => {},
    replaceProfile: async () => {},
    markUsed: async () => {},
    dispose: () => {}
  };
}

function fakeRuntime(
  evolu: M1EvoluRuntime["evolu"],
  memoryRepository: M1EvoluRuntime["memoryRepository"] = fakeMemoryRepository()
): M1EvoluRuntime {
  const store = {
    get: () => null,
    subscribe: () => () => {},
    [Symbol.dispose]: () => {}
  };
  const deps = {
    syncState: store,
    evoluError: store
  } as unknown as EvoluDeps;
  return {
    deps,
    evolu,
    repository: fakeRepository(),
    memoryRepository,
    setRelayWsUrls: () => {},
    deleteLocalDatabase: async () => ({ ok: true }) as const,
    dispose: async () => {}
  };
}

function runtimePorts(evolu: M1EvoluRuntime["evolu"], acquired: string[], released: string[] = []) {
  return {
    acquireRuntime: async (appOwner: Parameters<NonNullable<M1AppPorts["acquireRuntime"]>>[0]) => {
      acquired.push(appOwner.id);
      return {
        runtime: fakeRuntime(evolu),
        release: () => released.push(appOwner.id)
      };
    }
  };
}

/** One relay transport per entry, in the exact shape Evolu publishes. */
function syncSnapshot(
  name: string,
  ownerId: string,
  connections: readonly ("open" | "disconnected")[]
): SyncState {
  const transports = connections.map((connection, index) => ({
    type: "WebSocket",
    id: `transport-${index}`,
    label: `ws://127.0.0.1:${4400 + index * 10}/`,
    connection:
      connection === "open"
        ? { type: "Open", openedAt: 1, error: null }
        : { type: "Disconnected", disconnectedAt: 2, openedAt: null, error: null }
  }));
  return {
    transports,
    tenants: [
      {
        type: "Active",
        name,
        owners: [
          {
            type: "Writable",
            ownerId,
            routes: transports.map((transport) => ({
              type: "Complete",
              transportId: transport.id,
              completeAt: 3,
              lastSentAt: 3,
              lastReceivedAt: 3
            }))
          }
        ]
      }
    ]
  } as unknown as SyncState;
}

/** A runtime whose relay transports the test can open and drop. */
function syncRuntime(
  evolu: M1EvoluRuntime["evolu"],
  name: string,
  ownerId: string,
  initial: readonly ("open" | "disconnected")[]
): {
  readonly runtime: M1EvoluRuntime;
  set(connections: readonly ("open" | "disconnected")[]): void;
} {
  let value = syncSnapshot(name, ownerId, initial);
  const listeners = new Set<() => void>();
  const store = {
    get: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [Symbol.dispose]: () => {}
  };
  const runtime = {
    deps: { syncState: store, evoluError: store } as unknown as EvoluDeps,
    evolu,
    repository: fakeRepository(),
    memoryRepository: fakeMemoryRepository(),
    setRelayWsUrls: () => {},
    deleteLocalDatabase: async () => ({ ok: true }) as const,
    dispose: async () => {}
  };
  return {
    runtime,
    set(connections) {
      value = syncSnapshot(name, ownerId, connections);
      for (const listener of [...listeners]) listener();
    }
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function delayedAccountSecretValues(
  inner: AccountSecretKeyValueStore,
  key: string,
  gate: Promise<void>
): AccountSecretKeyValueStore {
  return {
    get: (name) => inner.get(name),
    delete: (name) => inner.delete(name),
    async set(name, value) {
      if (name === key) await gate;
      return inner.set(name, value);
    }
  };
}

function buttonContaining(root: ReactTestRenderer, label: string) {
  const visible = (node: import("react-test-renderer").ReactTestInstance): string =>
    node.children.map((child) => (typeof child === "string" ? child : visible(child))).join(" ");
  return root.root.findAllByType("button").find((node) => visible(node).includes(label));
}

/** A button inside the open sync-registration dialog, matched by exact label. */
function dialogButton(root: ReactTestRenderer, label: string) {
  const visible = (node: import("react-test-renderer").ReactTestInstance): string =>
    node.children.map((child) => (typeof child === "string" ? child : visible(child))).join("");
  const dialog = root.root.findByProps({ "data-testid": "m1-sync-registration-dialog" });
  return dialog.findAllByType("button").find((node) => visible(node).trim() === label);
}

/** A general-purpose session store for the reset-intent tests. */
function memorySessionStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key: string) => items.get(key) ?? null,
    key: (index: number) => Array.from(items.keys())[index] ?? null,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: string) => {
      items.set(key, value);
    }
  } as Storage;
}

/**
 * Installs a session store for the duration of a test. Bun's test runtime has
 * no sessionStorage, so persistence is only observable through this seam.
 */
function installSessionStorage(): { readonly store: Storage; readonly restore: () => void } {
  const original = (globalThis as { readonly sessionStorage?: Storage }).sessionStorage;
  const store = memorySessionStorage();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: store });
  return {
    store,
    restore: () =>
      Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: original })
  };
}

const REPLACE_INTENT_KEY = "m1:replace-intent:user-a";

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderM1App(
  ports: M1AppPorts,
  options?: { readonly createNodeMock?: (element: ReactElement) => unknown }
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  const createNodeMock = options?.createNodeMock;
  await act(async () => {
    root =
      createNodeMock === undefined
        ? create(<M1App ports={ports} />)
        : create(<M1App ports={ports} />, { createNodeMock });
  });
  await flush(15);
  return root;
}

/**
 * A signed-in workspace that already holds its Account Secret, with a device
 * table the tests can inspect. This is the approving device in the link flow.
 */
async function renderReadyDevice(options: {
  readonly userId: string;
  readonly values: AccountSecretKeyValueStore;
  readonly secret: Uint8Array;
  readonly linkClient: LinkClient;
}): Promise<{
  readonly root: ReactTestRenderer;
  readonly device: ReturnType<typeof deviceEvolu>;
  readonly acquired: string[];
}> {
  const acquired: string[] = [];
  const device = deviceEvolu(createM1Owner(options.secret));
  const root = await renderM1App({
    auth: accountAuth(options.userId, {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => options.values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    createLinkClient: () => options.linkClient,
    linkScanCapable: false,
    acquireRuntime: async (appOwner) => {
      acquired.push(appOwner.id);
      return { runtime: fakeRuntime(device.evolu), release: () => {} };
    }
  });
  return { root, device, acquired };
}

async function openHosts(root: ReactTestRenderer): Promise<void> {
  if (root.root.findAllByProps({ "data-testid": "m1-hosts-page" }).length > 0) return;
  const trigger = await waitFor(
    () => root.root.findAllByProps({ "data-testid": "m1-sidebar-hosts" })[0],
    "the Hosts destination"
  );
  await act(async () => {
    trigger.props.onClick({ currentTarget: trigger });
  });
  await flush(10);
}

async function enterLinkCode(root: ReactTestRenderer, code: string): Promise<void> {
  const typeSwitch = buttonContaining(root, "Type the code instead");
  if (typeSwitch !== undefined) {
    await act(async () => {
      typeSwitch.props.onClick();
    });
    await flush(10);
  }
  const input = root.root
    .findAllByType("input")
    .find((node) => node.props.autoComplete === "one-time-code");
  if (input === undefined) throw new Error("the link code input was not found");
  await act(async () => {
    input.props.onChange({ target: { value: code } });
  });
  const form = root.root
    .findAllByType("form")
    .find((node) =>
      node.findAllByType("input").some((child) => child.props.autoComplete === "one-time-code")
    );
  if (form === undefined) throw new Error("the link code form was not found");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
  });
  await flush(20);
}

async function joinAsScanner(
  relay: LinkRelayHarness,
  mode: "qr" | "code",
  token?: Uint8Array
): Promise<void> {
  const presenterPub = relay.initiatorPub;
  if (presenterPub === null) throw new Error("create the session first");
  const secret = new Uint8Array(32).fill(81);
  const scannerPub = x25519.getPublicKey(secret);
  const key = deriveLinkKeyV2({
    secret,
    peerPublic: presenterPub,
    sessionId: relay.sessionId,
    mode,
    ...(token === undefined ? {} : { token })
  });
  await relay.join(relay.sessionId, scannerPub, {
    mode,
    ...(token === undefined ? {} : { proof: linkJoinProof(token, relay.sessionId, scannerPub) }),
    keyConfirm: linkKeyConfirm(key, relay.sessionId, presenterPub, scannerPub)
  });
}

function text(tree: ReactTestRenderer): string {
  return JSON.stringify(tree.toJSON());
}

function visibleText(instance: import("react-test-renderer").ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join(" ");
}

function screenText(tree: ReactTestRenderer): string {
  return visibleText(tree.root);
}

function recoveryKeyText(root: ReactTestRenderer): string {
  const node = root.root.findByProps({ "data-testid": "m1-recovery-key" });
  return node.children.map((child) => (typeof child === "string" ? child : "")).join("");
}

/** The same account, with the address the owner gates display. */
function accountAuthAs(userId: string, email: string): AuthPort {
  return {
    ...accountAuth(userId, {}),
    getSession: async () => ({ userId, entitled: true, email })
  };
}

/**
 * `react-test-renderer` has no DOM. `GateSurface` reads `document.activeElement`
 * and compares it with `instanceof HTMLElement`, so those two globals are
 * supplied explicitly; every node the surface or the confirmation touches is an
 * instance of the fake constructor.
 */
class FakeElement {}

type FakeNode = {
  inert: boolean;
  isConnected: boolean;
  children?: readonly FakeNode[];
  focus: () => void;
  contains: (node: unknown) => boolean;
  closest: (selector: string) => FakeNode | null;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  querySelectorAll: (selector: string) => readonly FakeNode[];
};

function fakeNode(
  label: string,
  active: { current: FakeNode | null },
  focused: string[]
): FakeNode {
  const node = new FakeElement() as FakeElement & FakeNode;
  node.inert = false;
  node.isConnected = true;
  node.focus = () => {
    active.current = node;
    focused.push(label);
  };
  node.contains = (candidate) => candidate === node;
  node.closest = () => null;
  node.getAttribute = () => null;
  node.hasAttribute = () => false;
  node.querySelectorAll = () => [];
  return node;
}

function useFakeDocument(active: { current: FakeNode | null }): () => void {
  const globals = globalThis as { document?: unknown; HTMLElement?: unknown };
  const previousDocument = globals.document;
  const previousHTMLElement = globals.HTMLElement;
  globals.HTMLElement = FakeElement;
  globals.document = {
    get activeElement() {
      return active.current;
    },
    addEventListener() {},
    removeEventListener() {}
  };
  return () => {
    if (previousDocument === undefined) delete globals.document;
    else globals.document = previousDocument;
    if (previousHTMLElement === undefined) delete globals.HTMLElement;
    else globals.HTMLElement = previousHTMLElement;
  };
}

/**
 * The `GateSurface` on the recovery-key page, plus the shell it covers. The
 * column that contains the surface stands in for the gate's own wrapper: an
 * inerting pass that touched it would take the surface down with it.
 */
function gateSurfaceMock() {
  const focused: string[] = [];
  const active: { current: FakeNode | null } = { current: null };
  const previous = fakeNode("previous", active, focused);
  const header = fakeNode("header", active, focused);
  const column = fakeNode("column", active, focused);
  const controls = ["copy", "save", "continue"].map((label) => fakeNode(label, active, focused));
  const surface = fakeNode("surface", active, focused);
  surface.querySelectorAll = () => controls;
  surface.contains = (candidate) =>
    candidate === surface || controls.includes(candidate as FakeNode);
  column.contains = (candidate) => candidate === column || candidate === surface;
  const shell = fakeNode("shell", active, focused);
  shell.children = [header, column];
  surface.closest = (selector) => (selector === "main" ? shell : null);
  active.current = previous;

  return {
    active,
    focused,
    previous,
    header,
    column,
    surface,
    controls,
    createNodeMock: (element: ReactElement) => {
      const props = element.props as Record<string, unknown>;
      if (props["data-m1-app"] === true && props.tabIndex === -1) return surface;
      return null;
    }
  };
}

function elementText(node: unknown): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(elementText).join(" ");
  if (node !== null && typeof node === "object" && "props" in node) {
    return elementText((node as { props: { children?: unknown } }).props.children);
  }
  return "";
}

async function submitAuth(root: ReactTestRenderer): Promise<void> {
  const form = root.root
    .findAllByType("form")
    .find((node) => node.props["data-testid"] === "m1-auth-form");
  await act(async () => {
    form?.props.onSubmit({ preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function signIn(root: ReactTestRenderer, email: string): Promise<void> {
  const emailInput = root.root
    .findAllByType("input")
    .find((node) => node.props.id === "m1-auth-email");
  await act(async () => {
    emailInput?.props.onChange({ target: { value: email } });
  });
  await submitAuth(root);

  const passwordInput = root.root
    .findAllByType("input")
    .find((node) => node.props.id === "m1-auth-password");
  await act(async () => {
    passwordInput?.props.onChange({ target: { value: "correct horse battery staple" } });
  });
  await submitAuth(root);
}

async function signOut(root: ReactTestRenderer): Promise<void> {
  const direct = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Sign out");
  if (direct) {
    await act(async () => {
      direct.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return;
  }

  const account = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Account and settings");
  await act(async () => {
    account?.props.onClick();
  });
  // The account menu owns sign-out and confirms first.
  const menuSignOut = root.root.findAllByProps({ "data-testid": "m1-account-menu-signout" })[0];
  await act(async () => {
    menuSignOut?.props.onClick();
  });

  const confirm = root.root
    .findAllByType("button")
    .find((node) => node.props["data-testid"] === "m1-account-signout-confirm-button");
  await act(async () => {
    confirm?.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function waitFor<Value>(
  read: () => Value | undefined,
  description: string,
  timeoutMs = 2_000
): Promise<Value> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function pollUntil(
  check: () => boolean,
  description: string,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function sendMessage(
  root: ReactTestRenderer,
  prompt: string,
  sent: () => boolean
): Promise<void> {
  const textarea = await waitFor(
    () =>
      root.root
        .findAllByType("textarea")
        .find((node) => node.props["aria-label"] === "Message Cottage"),
    "the message textarea"
  );
  await act(async () => {
    textarea.props.onChange({ target: { value: prompt } });
  });
  const form = await waitFor(
    () =>
      root.root.findAllByType("form").find((node) => node.props["data-testid"] === "m1-composer"),
    "the composer form"
  );
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
  });
  await pollUntil(sent, "the chat request to reach streamChat");
}

const LINK_SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
const LINK_JOINER_SECRET = new Uint8Array(32).fill(61);
const LINK_JOINER_PUBLIC = x25519.getPublicKey(LINK_JOINER_SECRET);
const LINKED_SECRET = fixedBytes(62);

/**
 * A relay stand-in for the flipped flow. The new device creates a session and
 * polls; this fake joins with a fixed joiner key and seals LINKED_SECRET to the
 * initiator key exactly as the current device would after confirmation.
 */
class AppLinkClient implements LinkClient {
  creates = 0;
  createdInitiatorPub: Uint8Array | null = null;
  createdCode: string | null = null;
  waitCalls = 0;
  waitSignals: (AbortSignal | undefined)[] = [];
  waitGate: Promise<void> | null = null;
  joins = 0;
  sent = 0;

  async createSession(input: { initiatorPub: Uint8Array; code: string }) {
    this.creates += 1;
    this.createdInitiatorPub = Uint8Array.from(input.initiatorPub);
    this.createdCode = input.code;
    return { sessionId: LINK_SESSION_ID, expiresAt: Date.now() + 120_000, pairVersion: 2 };
  }

  private key(initiatorPub: Uint8Array): Uint8Array {
    return deriveLinkKeyV2({
      secret: LINK_JOINER_SECRET,
      peerPublic: initiatorPub,
      sessionId: LINK_SESSION_ID,
      mode: "code"
    });
  }

  async waitForStatus(input: {
    sessionId: string;
    until: (status: LinkStatusResult) => boolean;
    signal?: AbortSignal;
  }): Promise<LinkStatusResult> {
    this.waitCalls += 1;
    this.waitSignals.push(input.signal);
    if (this.waitGate !== null) await this.waitGate;
    if (input.signal?.aborted) throw new LinkClientError("aborted");
    const initiatorPub = this.createdInitiatorPub;
    if (initiatorPub === null) throw new Error("create first");
    const key = this.key(initiatorPub);
    const keyConfirm = linkKeyConfirm(key, LINK_SESSION_ID, initiatorPub, LINK_JOINER_PUBLIC);
    if (this.waitCalls === 1) {
      return {
        sessionId: LINK_SESSION_ID,
        status: "joined",
        initiatorPub,
        joinerPub: LINK_JOINER_PUBLIC,
        nonce: null,
        ciphertext: null,
        pairVersion: 2,
        scannerMode: "code",
        joinProof: null,
        keyConfirm,
        presenterConfirm: null,
        expiresAt: Date.now() + 120_000
      };
    }
    const presenterConfirm = linkPresenterConfirm(
      key,
      LINK_SESSION_ID,
      initiatorPub,
      LINK_JOINER_PUBLIC
    );
    const prepared = prepareLinkSecretV2({
      localSecret: LINK_JOINER_SECRET,
      peerPublic: initiatorPub,
      presenterPub: initiatorPub,
      scannerPub: LINK_JOINER_PUBLIC,
      sessionId: LINK_SESSION_ID,
      accountSecret: LINKED_SECRET,
      mode: "code"
    });
    const sealed = releaseLinkSecret(prepared, LINKED_SECRET);
    return {
      sessionId: LINK_SESSION_ID,
      status: "completed",
      initiatorPub,
      joinerPub: LINK_JOINER_PUBLIC,
      nonce: sealed.nonce,
      ciphertext: sealed.ciphertext,
      pairVersion: 2,
      scannerMode: "code",
      joinProof: null,
      keyConfirm,
      presenterConfirm,
      expiresAt: Date.now() + 120_000
    };
  }

  async lookup(): Promise<never> {
    throw new Error("not used by the new-device flow");
  }

  async join(): Promise<void> {
    this.joins += 1;
  }

  async sendSecret(): Promise<void> {
    this.sent += 1;
  }

  async confirmPresenter(): Promise<void> {
    // The fake host publishes its confirmation in the next status poll.
  }

  async getStatus(): Promise<never> {
    throw new Error("not used through the status path in this test");
  }
}

interface RelayWaiter {
  readonly until: (status: LinkStatusResult) => boolean;
  readonly resolve: (status: LinkStatusResult) => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Bidirectional in-memory relay for the two-device tests. Waiters resolve as
 * soon as a call changes the session, so the flow is deterministic and does not
 * depend on polling timers.
 */
class LinkRelayHarness implements LinkClient {
  readonly sessionId = LINK_SESSION_ID;
  code: string | null = null;
  initiatorPub: Uint8Array | null = null;
  joinerPub: Uint8Array | null = null;
  scannerMode: "qr" | "code" | null = null;
  joinProof: Uint8Array | null = null;
  keyConfirm: Uint8Array | null = null;
  presenterConfirm: Uint8Array | null = null;
  nonce: Uint8Array | null = null;
  ciphertext: Uint8Array | null = null;
  /** A malicious relay can corrupt the presenter confirmation in flight. */
  corruptPresenterConfirm = false;
  creates = 0;
  lookups = 0;
  joins = 0;
  secrets = 0;
  private waiters: RelayWaiter[] = [];

  async createSession(input: { initiatorPub: Uint8Array; code: string }) {
    this.creates += 1;
    this.code = input.code;
    this.initiatorPub = Uint8Array.from(input.initiatorPub);
    this.joinerPub = null;
    this.scannerMode = null;
    this.joinProof = null;
    this.keyConfirm = null;
    this.presenterConfirm = null;
    this.nonce = null;
    this.ciphertext = null;
    return { sessionId: this.sessionId, expiresAt: Date.now() + 120_000, pairVersion: 2 };
  }

  async lookup(code: string) {
    this.lookups += 1;
    if (this.initiatorPub === null || this.code !== code) {
      throw new LinkClientError("not-found");
    }
    return {
      sessionId: this.sessionId,
      initiatorPub: Uint8Array.from(this.initiatorPub),
      expiresAt: Date.now() + 120_000,
      pairVersion: 2
    };
  }

  async join(
    sessionId: string,
    joinerPub: Uint8Array,
    input?: {
      readonly mode: "qr" | "code";
      readonly proof?: Uint8Array;
      readonly keyConfirm: Uint8Array;
    }
  ): Promise<void> {
    if (sessionId !== this.sessionId || this.initiatorPub === null) {
      throw new LinkClientError("conflict");
    }
    this.joins += 1;
    this.joinerPub = Uint8Array.from(joinerPub);
    this.scannerMode = input?.mode ?? null;
    this.joinProof = input?.proof === undefined ? null : Uint8Array.from(input.proof);
    this.keyConfirm = input?.keyConfirm === undefined ? null : Uint8Array.from(input.keyConfirm);
    this.publish();
  }

  async sendSecret(sessionId: string, nonce: Uint8Array, ciphertext: Uint8Array): Promise<void> {
    if (sessionId !== this.sessionId || this.joinerPub === null) {
      throw new LinkClientError("conflict");
    }
    this.secrets += 1;
    this.nonce = Uint8Array.from(nonce);
    this.ciphertext = Uint8Array.from(ciphertext);
    this.publish();
  }

  async confirmPresenter(sessionId: string, presenterConfirm: Uint8Array): Promise<void> {
    if (sessionId !== this.sessionId) throw new LinkClientError("not-found");
    this.presenterConfirm = Uint8Array.from(presenterConfirm);
    this.publish();
  }

  async getStatus(sessionId: string): Promise<LinkStatusResult> {
    if (sessionId !== this.sessionId) throw new LinkClientError("not-found");
    return this.status();
  }

  async waitForStatus(input: {
    sessionId: string;
    until: (status: LinkStatusResult) => boolean;
    signal?: AbortSignal;
  }): Promise<LinkStatusResult> {
    if (input.signal?.aborted) throw new LinkClientError("aborted");
    if (input.sessionId !== this.sessionId) throw new LinkClientError("not-found");
    const current = this.status();
    if (input.until(current)) return current;
    return new Promise<LinkStatusResult>((resolve, reject) => {
      const waiter: RelayWaiter = {
        until: input.until,
        resolve,
        reject,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      };
      if (input.signal !== undefined) {
        waiter.onAbort = () => {
          this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
          reject(new LinkClientError("aborted"));
        };
        input.signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private status(): LinkStatusResult {
    if (this.initiatorPub === null) throw new LinkClientError("not-found");
    const completed = this.nonce !== null && this.ciphertext !== null;
    return {
      sessionId: this.sessionId,
      status: completed ? "completed" : this.joinerPub !== null ? "joined" : "open",
      initiatorPub: Uint8Array.from(this.initiatorPub),
      joinerPub: this.joinerPub === null ? null : Uint8Array.from(this.joinerPub),
      nonce: this.nonce === null ? null : Uint8Array.from(this.nonce),
      ciphertext: this.ciphertext === null ? null : Uint8Array.from(this.ciphertext),
      pairVersion: 2,
      scannerMode: this.scannerMode,
      joinProof: this.joinProof === null ? null : Uint8Array.from(this.joinProof),
      keyConfirm: this.keyConfirm === null ? null : Uint8Array.from(this.keyConfirm),
      presenterConfirm:
        this.presenterConfirm === null
          ? null
          : this.corruptPresenterConfirm
            ? new Uint8Array(32).fill(1)
            : Uint8Array.from(this.presenterConfirm),
      expiresAt: Date.now() + 120_000
    };
  }

  private publish(): void {
    if (this.waiters.length === 0) return;
    const status = this.status();
    for (const waiter of [...this.waiters]) {
      if (!waiter.until(status)) continue;
      this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
      if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.resolve(status);
    }
  }
}

/** A second device sharing one relay: the existing device joins by code, so its
 *  auto-shown QR session must not overwrite the new device's session. */
function withoutCreating(relay: LinkRelayHarness): LinkClient {
  return {
    createSession: () => new Promise<never>(() => {}),
    lookup: (code) => relay.lookup(code),
    join: (sessionId, scannerPub, input) => relay.join(sessionId, scannerPub, input),
    confirmPresenter: (sessionId, confirm) => relay.confirmPresenter(sessionId, confirm),
    sendSecret: (sessionId, nonce, ciphertext) => relay.sendSecret(sessionId, nonce, ciphertext),
    getStatus: (sessionId) => relay.getStatus(sessionId),
    waitForStatus: (input) => relay.waitForStatus(input)
  };
}

function deviceEvolu(
  appOwner: M1EvoluRuntime["evolu"]["appOwner"],
  initialRows: DeviceRow[] = []
): {
  readonly evolu: M1EvoluRuntime["evolu"];
  readonly rows: DeviceRow[];
} {
  const rows: DeviceRow[] = [...initialRows];
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const evolu = {
    name: "fake",
    appOwner,
    async loadQuery() {
      return rows;
    },
    subscribeQuery() {
      return (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
    },
    insert(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      rows.push({
        ...values,
        id: `device-row-${rows.length}`,
        createdAt: values.signedAt,
        updatedAt: null,
        isDeleted: null,
        ownerId: "owner"
      } as unknown as DeviceRow);
      options?.onSuccess?.();
      emit();
      return { id: `device-row-${rows.length}` };
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      const index = rows.findIndex((row) => row.id === values.id);
      if (index >= 0) rows[index] = { ...rows[index]!, ...values } as DeviceRow;
      options?.onSuccess?.();
      emit();
      return { id: String(values.id) };
    }
  } as unknown as M1EvoluRuntime["evolu"];
  return { evolu, rows };
}

beforeEach(() => {
  clearToken();
});

afterEach(() => {
  clearToken();
});

test("account A -> sign out -> account B isolates owner state and disposes A", async () => {
  const secretA = fixedBytes(21);
  const ownerA = createM1Owner(secretA);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secretA));

  const acquired: string[] = [];
  const released: string[] = [];
  const disposed: string[] = [];
  const auth = accountAuth("user-a", { "b@example.test": "user-b" });
  const fakeEvolu = {
    name: "fake",
    appOwner: ownerA
  } as unknown as M1EvoluRuntime["evolu"];

  const root = await renderM1App({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    disposeWorkspace: (userId) => disposed.push(userId),
    ...runtimePorts(fakeEvolu, acquired, released)
  });

  const statusA = root.root.findByProps({ "data-testid": "m1-account-status" });
  expect(statusA.props["aria-label"]).toBe("Saving to your account");
  expect(text(root)).not.toContain("Saved on this device · waiting to sync");
  expect(text(root)).not.toContain("Synced via relay");
  expect(text(root)).not.toContain("No relay is syncing this workspace.");
  expect(text(root)).not.toContain("1 verified device");
  expect(text(root)).not.toContain("Relay pass inputs");
  expect(text(root)).toContain("What are we working on?");
  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(acquired).toEqual([ownerA.id]);

  await signOut(root);
  expect(disposed).toContain("user-a");
  expect(released).toContain(ownerA.id);
  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(text(root)).toContain("Sign in");

  await signIn(root, "b@example.test");
  await flush(20);

  expect(text(root)).toContain("Start using Cottage");
  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(acquired).toEqual([ownerA.id]);
  root.unmount();
});

test("a recorded retirement is resumed when the owner loads and cleared after the read-back", async () => {
  const secret = fixedBytes(61);
  const owner = createM1Owner(secret);
  const retiredLocator = deriveLocator(fixedBytes(62));
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save({
    ...recordFor("user-a", secret),
    retiredLocator
  });
  const envelopes = memoryEnvelopeClient([
    { locator: retiredLocator, bytes: fixedBytes(131), version: 1 }
  ]);
  const acquired: string[] = [];
  const released: string[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: envelopes,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"],
      acquired,
      released
    )
  });

  await flush(50);
  expect(envelopes.records.has(retiredLocator)).toBe(false);
  const stored = await createAccountSecretStore(values, "user-a").load();
  expect(stored?.locator).toBe(FIXED_LOCATOR);
  expect(stored?.retiredLocator).toBeUndefined();
  root.unmount();
});

test("a ready owner derives the cache secret and an account switch replaces it", async () => {
  const secretA = fixedBytes(91);
  const secretB = fixedBytes(92);
  const cacheSecretA = deriveTinfoilCacheSecret(secretA);
  const cacheSecretB = deriveTinfoilCacheSecret(secretB);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secretA));
  await createAccountSecretStore(values, "user-b").save(recordFor("user-b", secretB));

  const logWrites: string[] = [];
  const original = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info
  };
  for (const key of ["log", "error", "warn", "info"] as const) {
    console[key] = (...args: unknown[]) => logWrites.push(args.map(String).join(" "));
  }
  const storageWrites: string[] = [];
  const originalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: (key: string, value: string) => storageWrites.push(`${key}${value}`),
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0
    }
  });

  try {
    const captured: StreamOptions[] = [];

    const root = await renderM1App({
      auth: accountAuth("user-a", { "b@example.test": "user-b" }),
      connect: async () => connection,
      streamChat: capturingStream(captured),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      acquireRuntime: async (appOwner) => {
        const device = deviceEvolu(appOwner);
        return { runtime: fakeRuntime(device.evolu), release: () => {} };
      }
    });

    await sendMessage(root, "first turn", () => captured.length === 1);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.cacheSecret).toBe(cacheSecretA);
    expect(text(root)).not.toContain(cacheSecretA);

    await signOut(root);
    await flush(20);
    expect(text(root)).not.toContain("Account secret stored for this account");
    expect(text(root)).not.toContain("m1-composer");
    expect(captured).toHaveLength(1);

    await signIn(root, "b@example.test");
    await flush(40);

    await sendMessage(root, "second turn", () => captured.length === 2);
    expect(captured).toHaveLength(2);
    expect(captured[1]?.cacheSecret).toBe(cacheSecretB);
    expect(captured[1]?.cacheSecret).not.toBe(cacheSecretA);

    const logged = logWrites.join("\n");
    expect(logged).not.toContain(cacheSecretA);
    expect(logged).not.toContain(cacheSecretB);
    const persisted = storageWrites.join("");
    expect(persisted).not.toContain(cacheSecretA);
    expect(persisted).not.toContain(cacheSecretB);
    root.unmount();
  } finally {
    console.log = original.log;
    console.error = original.error;
    console.warn = original.warn;
    console.info = original.info;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: originalStorage
    });
  }
});

test("IndexedDB open failure is visible and starts no runtime", async () => {
  const acquired: string[] = [];
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => {
      throw new Error("indexeddb unavailable");
    },
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(22))
      } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });

  expect(text(root)).toContain("Cottage can't save on this device");
  expect(text(root)).not.toContain("Start using Cottage");
  // A fatal gate has no step to announce.
  expect(root.root.findAllByProps({ "aria-current": "step" })).toHaveLength(0);
  expect(acquired).toEqual([]);
  root.unmount();
});

test("a relay failure keeps local history readable and starts the runtime", async () => {
  const secret = fixedBytes(23);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const acquired: string[] = [];
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({
      status: "error",
      message: "The relay could not be reached."
    }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });

  // The local database is the source of truth for reads. A relay failure is a
  // sync state, not a screen.
  expect(text(root)).not.toContain("Your workspace could not connect");
  expect(text(root)).toContain("m1-composer");
  expect(text(root)).toContain("Saved on this device");
  expect(screenText(root)).not.toContain("Not syncing until this device is admitted");
  expect(text(root)).not.toContain("The relay could not be reached.");
  expect(text(root)).not.toContain("VITE_RELAY_DEV_PASS_JSON");
  expect(acquired).toEqual([owner.id]);
  root.unmount();
});

test("an active runtime loads the memory repository for chat before Settings opens", async () => {
  const secret = fixedBytes(73);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const memory: MemoryRecord = {
    id: "mem-tea",
    text: "Drinks tea after lunch",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  };
  let snapshot: readonly MemoryRecord[] = [];
  let loadCalls = 0;
  const listeners = new Set<() => void>();
  const memoryRepository: M1EvoluRuntime["memoryRepository"] = {
    async load() {
      loadCalls += 1;
      snapshot = [memory];
      for (const listener of [...listeners]) listener();
      return snapshot;
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async create() {
      return "memory-created";
    },
    async update() {},
    async remove() {},
    async clear() {},
    async replaceProfile() {},
    async markUsed() {},
    dispose() {}
  };

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    acquireRuntime: async (appOwner) => {
      const device = deviceEvolu(appOwner);
      return { runtime: fakeRuntime(device.evolu, memoryRepository), release: () => {} };
    }
  });
  await flush(30);

  // The app itself starts the load from the active runtime, not a Settings
  // visit, and the chat receives the populated repository.
  expect(loadCalls).toBe(1);
  expect(memoryRepository.getSnapshot()).toEqual([memory]);
  const chat = root.root.findByType(M1Chat);
  expect(chat.props.history?.memory?.getSnapshot()).toEqual([memory]);
  root.unmount();
});

test("a retryable admission after success keeps the admitted runtime", async () => {
  const secret = fixedBytes(24);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  let attempts = 0;
  const acquired: string[] = [];
  const released: string[] = [];
  const basePorts: M1AppPorts = {
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => {
      attempts += 1;
      return attempts === 1
        ? { status: "admitted", mode: "pass" }
        : {
            status: "retryable",
            reason: "rate-limited",
            message: "The relay is rate limiting admission. Try again shortly."
          };
    },
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"],
      acquired,
      released
    )
  };

  const root = await renderM1App(basePorts);
  expect(acquired).toEqual([owner.id]);
  expect(text(root)).not.toContain("Account secret stored for this account");

  const nextPassSource = {
    async mint() {
      return { pass: "unused", passSignature: "unused" };
    }
  };
  await act(async () => {
    root.update(<M1App ports={{ ...basePorts, passSource: nextPassSource }} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  expect(attempts).toBe(2);
  expect(released).toEqual([]);
  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(text(root)).not.toContain("rate limiting admission");
  root.unmount();
});

test("enrollment stores the Account Secret, shows the recovery key once, and confirms", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const envelopes = memoryEnvelopeClient();
  const secret = fixedBytes(31);
  const recovery = fixedBytes(32);
  const owner = createM1Owner(secret);
  const acquired: string[] = [];
  const captured: StreamOptions[] = [];
  const logWrites: string[] = [];
  const original = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info
  };
  for (const key of ["log", "error", "warn", "info"] as const) {
    console[key] = (...args: unknown[]) => logWrites.push(args.map(String).join(" "));
  }
  const storageWrites: string[] = [];
  const originalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: (key: string, value: string) => storageWrites.push(`${key}${value}`),
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0
    }
  });

  try {
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: capturingStream(captured),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: envelopes,
      generateAccountSecret: () => secret,
      generateRecoveryKey: () => recovery,
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        { name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"],
        acquired
      )
    });

    expect(text(root)).toContain("Start using Cottage");
    expect(text(root)).toContain(
      "Your threads are private. Next you'll get a recovery key that brings them back on a new device."
    );
    expect(root.root.findAllByProps({ "aria-current": "step" })).toHaveLength(0);
    expect(text(root)).not.toContain("Start\nRecovery key\nDone");
    await act(async () => {
      buttonContaining(root, "Create account")?.props.onClick();
    });
    await flush(50);

    expect(text(root)).toContain("Save your recovery key");
    expect(text(root)).toContain("This file is not encrypted. Keep the recovery key offline.");
    expect(text(root)).not.toContain("Save this key. You'll need it if you lose your devices.");
    expect(root.root.findAllByProps({ "aria-current": "step" })).toHaveLength(0);
    expect(text(root)).not.toContain("Start over");
    expect(text(root)).not.toContain("Signed in as");
    expect(recoveryKeyText(root)).toBe(formatRecoveryKey(encodeRecoveryKey(recovery)));
    expect(envelopes.puts).toBe(1);
    const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
    expect(stored.accountSecret).toBe(toBase64Url(secret));
    expect(stored.acknowledgedAt).toBeNull();

    const continueBefore = buttonContaining(root, "Continue");
    expect(continueBefore?.props.disabled).toBe(true);

    const checkbox = root.root
      .findAllByType("input")
      .find((node) => node.props.type === "checkbox");
    await act(async () => {
      checkbox?.props.onChange({ target: { checked: true } });
    });
    expect(buttonContaining(root, "Continue")?.props.disabled).toBe(false);
    await act(async () => {
      buttonContaining(root, "Continue")?.props.onClick();
    });
    await flush(30);

    expect(text(root)).not.toContain("Account secret stored for this account");
    expect(text(root)).not.toContain("Save your recovery key");
    await sendMessage(root, "enrollment turn", () => captured.length === 1);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.cacheSecret).toBe(deriveTinfoilCacheSecret(secret));
    expect(
      (await createAccountSecretStore(values, "user-a").load())?.acknowledgedAt
    ).not.toBeNull();
    expect(acquired).toEqual([owner.id]);
    expect(storageWrites.join("")).not.toContain(toBase64Url(secret));
    expect(storageWrites.join("")).not.toContain(RECOVERY_KEY_TEXT);
    expect(logWrites.join("\n")).not.toContain(toBase64Url(secret));
    expect(logWrites.join("\n")).not.toContain(RECOVERY_KEY_TEXT);
    root.unmount();
  } finally {
    console.log = original.log;
    console.error = original.error;
    console.warn = original.warn;
    console.info = original.info;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: originalStorage
    });
  }
});

test("a failed envelope PUT keeps the recovery key visible and blocks continuation", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const envelopes = memoryEnvelopeClient([], { failPuts: 1 });
  const secret = fixedBytes(33);
  const recovery = fixedBytes(34);

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: envelopes,
    generateAccountSecret: () => secret,
    generateRecoveryKey: () => recovery,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: createM1Owner(secret) } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  await act(async () => {
    buttonContaining(root, "Create account")?.props.onClick();
  });
  await flush(50);

  expect(text(root)).toContain("Save your recovery key");
  expect(text(root)).toContain("Cottage's service is unavailable");
  expect(recoveryKeyText(root)).toBe(formatRecoveryKey(encodeRecoveryKey(recovery)));
  expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();

  const checkbox = root.root.findAllByType("input").find((node) => node.props.type === "checkbox");
  await act(async () => {
    checkbox?.props.onChange({ target: { checked: true } });
  });
  const confirm = buttonContaining(root, "Continue");
  expect(confirm?.props.disabled).toBe(true);

  await act(async () => {
    buttonContaining(root, "Try saving again")?.props.onClick();
  });
  await flush(50);

  const retryConfirm = buttonContaining(root, "Continue");
  expect(retryConfirm?.props.disabled).toBe(false);
  expect((await createAccountSecretStore(values, "user-a").load())?.accountSecret).toBe(
    toBase64Url(secret)
  );
  expect(text(root)).not.toContain("Try saving again");
  root.unmount();
});

test("a partial envelope replication warns, keeps the workspace, and retries the failed replica", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const envelopes = memoryEnvelopeClient([], { partialPuts: 1 });
  const secret = fixedBytes(35);
  const recovery = fixedBytes(36);

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: envelopes,
    generateAccountSecret: () => secret,
    generateRecoveryKey: () => recovery,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: createM1Owner(secret) } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  await act(async () => {
    buttonContaining(root, "Create account")?.props.onClick();
  });
  await flush(50);

  expect(text(root)).toContain("Save your recovery key");
  expect(text(root)).toContain("reached some services");
  expect(text(root)).toContain("Try again");
  const checkbox = root.root.findAllByType("input").find((node) => node.props.type === "checkbox");
  await act(async () => {
    checkbox?.props.onChange({ target: { checked: true } });
  });
  const confirm = buttonContaining(root, "Continue");
  expect(confirm?.props.disabled).toBe(false);

  await act(async () => {
    buttonContaining(root, "Try again")?.props.onClick();
  });
  await flush(50);

  expect(text(root)).not.toContain("Try again");
  expect((await createAccountSecretStore(values, "user-a").load())?.accountSecret).toBe(
    toBase64Url(secret)
  );
  root.unmount();
});

test("restore derives the same owner as enrollment and never creates a new workspace", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const envelopes = memoryEnvelopeClient([
    { locator: FIXED_LOCATOR, bytes: FIXED_ENVELOPE, version: ENVELOPE_VERSION }
  ]);
  const expectedOwner = createM1Owner(ACCOUNT_SECRET);
  const acquired: string[] = [];
  const captured: StreamOptions[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: capturingStream(captured),
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: envelopes,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: expectedOwner } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });

  const input = root.root.findByProps({ "aria-label": "Recovery key" });
  await act(async () => {
    input.props.onChange({ target: { value: formatRecoveryKey(RECOVERY_KEY_TEXT) } });
  });
  await act(async () => {
    buttonContaining(root, "Restore")?.props.onClick();
  });
  await flush(400);

  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(text(root)).not.toContain("Start using Cottage");
  expect(acquired).toEqual([expectedOwner.id]);
  await sendMessage(root, "restored turn", () => captured.length === 1);
  expect(captured).toHaveLength(1);
  expect(captured[0]?.cacheSecret).toBe(deriveTinfoilCacheSecret(ACCOUNT_SECRET));
  const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
  expect(stored.accountSecret).toBe(toBase64Url(ACCOUNT_SECRET));
  expect(stored.pinnedEnvelopeVersion).toBe(ENVELOPE_VERSION);
  expect(stored.acknowledgedAt).not.toBeNull();
  root.unmount();
});

test("restore warns when a newer envelope was present but invalid", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const base = memoryEnvelopeClient();
  const tampered: EnvelopeClient = {
    ...base,
    async getCandidates() {
      return [
        { base: "test", version: 2, bytes: new Uint8Array(131) },
        { base: "test", version: 1, bytes: FIXED_ENVELOPE }
      ];
    }
  };
  const expectedOwner = createM1Owner(ACCOUNT_SECRET);
  const acquired: string[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: tampered,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: expectedOwner } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });

  const input = root.root.findByProps({ "aria-label": "Recovery key" });
  await act(async () => {
    input.props.onChange({ target: { value: RECOVERY_KEY_TEXT } });
  });
  await act(async () => {
    buttonContaining(root, "Restore")?.props.onClick();
  });
  await flush(400);

  const status = root.root.findByProps({ "data-testid": "m1-account-status" });
  expect(status.props["aria-label"]).toContain("A newer saved copy (version 2) failed to open.");
  expect(status.props["aria-label"]).toContain("flagged as damaged and was not used");
  expect(status.props.title).toContain("restored version 1 instead");
  expect(screenText(root)).not.toContain("A newer saved copy (version 2)");
  expect(acquired).toEqual([expectedOwner.id]);
  const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
  expect(stored.pinnedEnvelopeVersion).toBe(1);
  root.unmount();
});

test("a bad recovery-key checksum is rejected before any envelope request", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const envelopes = memoryEnvelopeClient();
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: envelopes,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(35))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  const broken = `${RECOVERY_KEY_TEXT.slice(0, -1)}${RECOVERY_KEY_TEXT.endsWith("1") ? "2" : "1"}`;
  const input = root.root.findByProps({ "aria-label": "Recovery key" });
  await act(async () => {
    input.props.onChange({ target: { value: broken } });
  });
  await act(async () => {
    buttonContaining(root, "Restore")?.props.onClick();
  });
  await flush(30);

  expect(text(root)).toContain("That recovery key isn't valid");
  expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
  expect(envelopes.puts).toBe(0);
  root.unmount();
});

test("missing envelope and wrong key fail closed with distinct copy", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const missing = memoryEnvelopeClient();
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: missing,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(36))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  const input = root.root.findByProps({ "aria-label": "Recovery key" });
  await act(async () => {
    input.props.onChange({ target: { value: RECOVERY_KEY_TEXT } });
  });
  await act(async () => {
    buttonContaining(root, "Restore")?.props.onClick();
  });
  await flush(40);
  expect(text(root)).toContain("Nothing was found for this recovery key");
  expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();

  // A different recovery key finds the envelope but fails the AEAD.
  const otherRecovery = fixedBytes(37);
  const otherLocator = deriveLocator(otherRecovery);
  const wrongKeyClient = memoryEnvelopeClient([
    { locator: otherLocator, bytes: FIXED_ENVELOPE, version: ENVELOPE_VERSION }
  ]);
  await act(async () => {
    root.update(
      <M1App
        ports={{
          auth: accountAuth("user-a", {}),
          connect: async () => connection,
          streamChat: fixtureStream,
          digestStorage: null,
          createAccountSecretKeyValueStore: () => values,
          envelopeClient: wrongKeyClient,
          checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
          relayReady: () => true,
          relayWsUrl: "ws://127.0.0.1:4400/",
          relayConfigError: null,
          ...runtimePorts(
            {
              name: "fake",
              appOwner: createM1Owner(fixedBytes(38))
            } as unknown as M1EvoluRuntime["evolu"],
            []
          )
        }}
      />
    );
  });
  await flush(20);
  const inputAgain = root.root.findByProps({ "aria-label": "Recovery key" });
  await act(async () => {
    inputAgain.props.onChange({ target: { value: encodeRecoveryKey(otherRecovery) } });
  });
  await act(async () => {
    buttonContaining(root, "Restore")?.props.onClick();
  });
  await flush(400);
  expect(text(root)).toContain("doesn't match the saved account");
  expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
  root.unmount();
});

test("an in-flight create is fenced to A and B never sees A's recovery key", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const gate = deferred();
  const delayed = delayedAccountSecretValues(values, "accountSecret:user-a", gate.promise);
  const envelopes = memoryEnvelopeClient();
  const acquired: string[] = [];
  const auth = accountAuth("user-a", {
    "a@example.test": "user-a",
    "b@example.test": "user-b"
  });
  const secret = fixedBytes(41);
  const recovery = fixedBytes(42);

  const root = await renderM1App({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => delayed,
    envelopeClient: envelopes,
    generateAccountSecret: () => secret,
    generateRecoveryKey: () => recovery,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: createM1Owner(secret) } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });

  expect(text(root)).toContain("Start using Cottage");
  await act(async () => {
    buttonContaining(root, "Create account")?.props.onClick();
  });
  await flush(50);

  await signOut(root);
  await signIn(root, "b@example.test");
  expect(text(root)).toContain("Start using Cottage");

  gate.resolve();
  await flush(40);

  expect(text(root)).not.toContain("Save your recovery key");
  expect(text(root)).not.toContain('"data-testid":"m1-recovery-key"');
  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(acquired).toEqual([]);

  // A later returns to A with nothing persisted: the fenced create must not
  // write after sign-out, and the envelope written for it is removed.
  await signOut(root);
  await signIn(root, "a@example.test");
  await flush(20);
  expect(text(root)).toContain("Start using Cottage");
  expect(text(root)).not.toContain("Save your recovery key");
  expect(await values.get("accountSecret:user-a")).toBeUndefined();
  expect(envelopes.records.size).toBe(0);
  root.unmount();
});

test("an in-flight restore is fenced to A and B has no A account secret", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const gate = deferred();
  const delayed = delayedAccountSecretValues(values, "accountSecret:user-a", gate.promise);
  const envelopes = memoryEnvelopeClient([
    { locator: FIXED_LOCATOR, bytes: FIXED_ENVELOPE, version: ENVELOPE_VERSION }
  ]);
  const acquired: string[] = [];
  const auth = accountAuth("user-a", {
    "a@example.test": "user-a",
    "b@example.test": "user-b"
  });

  const root = await renderM1App({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => delayed,
    envelopeClient: envelopes,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(ACCOUNT_SECRET)
      } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });

  const keyInput = root.root.findByProps({ "aria-label": "Recovery key" });
  await act(async () => {
    keyInput.props.onChange({ target: { value: RECOVERY_KEY_TEXT } });
  });
  await act(async () => {
    buttonContaining(root, "Restore")?.props.onClick();
  });
  await flush(400);

  await signOut(root);
  await signIn(root, "b@example.test");

  gate.resolve();
  await flush(40);

  expect(text(root)).toContain("Start using Cottage");
  expect(text(root)).not.toContain(createM1Owner(ACCOUNT_SECRET).id);
  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(await values.get("accountSecret:user-b")).toBeUndefined();
  expect(await values.get("accountSecret:user-a")).toBeDefined();
  expect(acquired).toEqual([]);
  root.unmount();
});

test("a corrupt stored account secret offers Start over and clears only that account", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set("accountSecret:user-a", {
    userId: "user-a",
    accountSecret: "not-a-secret",
    locator: FIXED_LOCATOR,
    envelopeVersion: ENVELOPE_VERSION,
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: "2026-11-28T12:00:00.000Z"
  });
  await values.set("accountSecret:user-b", recordFor("user-b", fixedBytes(43)));

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(44))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  expect(text(root)).toContain("Cottage can't unlock this device");
  expect(text(root)).toContain("Start over");
  // The reset is destructive, so the first click only asks; the record is
  // untouched until the confirmation is accepted.
  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(30);
  expect(text(root)).toContain("Start over?");
  expect(screenText(root)).toContain(
    "This removes your saved sign-in from this device. Your other devices will need to sign in again. It can't be undone."
  );
  expect(await values.get("accountSecret:user-a")).toBeDefined();

  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(30);

  expect(await values.get("accountSecret:user-a")).toBeUndefined();
  expect(await values.get("accountSecret:user-b")).toBeDefined();
  expect(text(root)).toContain("Start using Cottage");
  root.unmount();
});

test("start over arms a replace pass for the new workspace and clears it after admission", async () => {
  const session = installSessionStorage();
  try {
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set(accountSecretKey("user-a"), {
      userId: "user-a",
      accountSecret: "not-a-secret",
      locator: FIXED_LOCATOR,
      envelopeVersion: ENVELOPE_VERSION,
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    });
    const purposes: Array<string | undefined> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      generateAccountSecret: () => fixedBytes(61),
      generateRecoveryKey: () => fixedBytes(62),
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return { status: "admitted", mode: "pass" };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(fixedBytes(61))
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    await act(async () => {
      buttonContaining(root, "Start over")?.props.onClick();
    });
    await flush(30);
    await act(async () => {
      buttonContaining(root, "Start over")?.props.onClick();
    });
    await flush(30);
    expect(text(root)).toContain("Start using Cottage");
    expect(session.store.getItem(REPLACE_INTENT_KEY)).not.toBeNull();

    await act(async () => {
      buttonContaining(root, "Create account")?.props.onClick();
    });
    await flush(50);
    const checkbox = root.root
      .findAllByType("input")
      .find((node) => node.props.type === "checkbox");
    await act(async () => {
      checkbox?.props.onChange({ target: { checked: true } });
    });
    await act(async () => {
      buttonContaining(root, "Continue")?.props.onClick();
    });
    await pollUntil(() => purposes.length > 0, "the first admission");

    expect(purposes[0]).toBe("replace");
    // The intent is one-shot: after a successful admission it is gone, and the
    // replace is not followed by an immediate register admission.
    await flush(40);
    expect(purposes).toEqual(["replace"]);
    expect(session.store.getItem(REPLACE_INTENT_KEY)).toBeNull();
    root.unmount();
  } finally {
    session.restore();
  }
});

test("first-ever onboarding registers and never arms a replace", async () => {
  const session = installSessionStorage();
  try {
    const values = createMemoryAccountSecretKeyValueStore();
    const purposes: Array<string | undefined> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      generateAccountSecret: () => fixedBytes(64),
      generateRecoveryKey: () => fixedBytes(65),
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return { status: "admitted", mode: "pass" };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(fixedBytes(64))
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    expect(text(root)).toContain("Start using Cottage");
    await act(async () => {
      buttonContaining(root, "Create account")?.props.onClick();
    });
    await flush(50);
    const checkbox = root.root
      .findAllByType("input")
      .find((node) => node.props.type === "checkbox");
    await act(async () => {
      checkbox?.props.onChange({ target: { checked: true } });
    });
    await act(async () => {
      buttonContaining(root, "Continue")?.props.onClick();
    });
    await pollUntil(() => purposes.length > 0, "the first admission");

    expect(purposes[0]).toBe("register");
    expect(session.store.getItem(REPLACE_INTENT_KEY)).toBeNull();
    root.unmount();
  } finally {
    session.restore();
  }
});

test("a replace-required admission waits for the explicit confirmation to arm replace", async () => {
  const session = installSessionStorage();
  try {
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set(accountSecretKey("user-a"), recordFor("user-a", fixedBytes(67)));
    const purposes: Array<string | undefined> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return {
          status: "blocked",
          reason: "replace-required",
          message:
            "This account already has a workspace on the relay. Replace its relay registration to continue."
        };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(fixedBytes(67))
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    await pollUntil(
      () => buttonContaining(root, "Use this device for your account") !== undefined,
      "the replace-required action"
    );
    expect(purposes[0]).toBe("register");
    expect(buttonContaining(root, "Retry")).toBeUndefined();

    await act(async () => {
      buttonContaining(root, "Use this device for your account")?.props.onClick();
    });
    await flush(20);
    expect(screenText(root)).toContain("Other devices stop updating until you link them again");
    await act(async () => {
      buttonContaining(root, "Cancel")?.props.onClick();
    });
    await flush(10);
    // Opening and dismissing the confirmation must not arm the destructive replace.
    expect(purposes).toHaveLength(1);
    expect(session.store.getItem(REPLACE_INTENT_KEY)).toBeNull();
    root.unmount();
  } finally {
    session.restore();
  }
});

test("only the explicit Use this device for your account confirmation arms replace", async () => {
  const session = installSessionStorage();
  try {
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set(accountSecretKey("user-a"), recordFor("user-a", fixedBytes(67)));
    const purposes: Array<string | undefined> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return {
          status: "blocked",
          reason: "replace-required",
          message:
            "This account already has a workspace on the relay. Replace its relay registration to continue."
        };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(fixedBytes(67))
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    await pollUntil(
      () => buttonContaining(root, "Use this device for your account") !== undefined,
      "the replace action"
    );
    await act(async () => {
      buttonContaining(root, "Use this device for your account")?.props.onClick();
    });
    await flush(20);
    expect(screenText(root)).toContain(
      "Other devices stop updating until you link them again or restore with your current recovery key"
    );
    expect(purposes).toHaveLength(1);

    const confirm = dialogButton(root, "Use this device");
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm?.props.onClick();
    });
    await pollUntil(() => purposes.length >= 2, "the replacing admission");
    expect(purposes[1]).toBe("replace");
    expect(session.store.getItem(REPLACE_INTENT_KEY)).not.toBeNull();
    root.unmount();
  } finally {
    session.restore();
  }
});

test("an admitted workspace surfaces a blocked relay with safe copy", async () => {
  const secret = fixedBytes(77);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmissions: async () => ({
      status: "admitted",
      mode: "pass",
      registeredRelays: ["relay-a"],
      blockedRelays: [{ label: "relay-b", reason: "inactive", message: "RAW CONTROL PLANE TEXT" }]
    }),
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    relayReady: () => true,
    relayConfigError: null,
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(() => screenText(root).includes("Partly saved"), "the partial sync status");
  const status = root.root.findByProps({ "data-testid": "m1-account-status" });
  const detail = String(status.props.title);
  expect(detail).toContain("relay-b");
  expect(detail).toContain("this account is inactive");
  expect(detail).not.toContain("RAW CONTROL PLANE TEXT");
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(0);
  root.unmount();
});

test("a replace-required blocked relay offers the explicit Replace action while admitted", async () => {
  const secret = fixedBytes(78);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const purposes: Array<string | undefined> = [];
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmissions: async (options) => {
      purposes.push(options.passPurpose);
      return {
        status: "admitted",
        mode: "pass",
        registeredRelays: ["relay-a"],
        blockedRelays: [
          {
            label: "relay-b",
            reason: "replace-required",
            message: "RAW CONTROL PLANE TEXT"
          }
        ]
      };
    },
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    relayReady: () => true,
    relayConfigError: null,
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => buttonContaining(root, "Use this device for your account") !== undefined,
    "the Replace action beside the blocked relay"
  );
  expect(screenText(root)).not.toContain("RAW CONTROL PLANE TEXT");

  await act(async () => {
    buttonContaining(root, "Use this device for your account")?.props.onClick();
  });
  await flush(20);
  const confirm = dialogButton(root, "Use this device");
  expect(confirm).toBeDefined();
  await act(async () => {
    confirm?.props.onClick();
  });
  await pollUntil(() => purposes.length >= 2, "the replacing admission");
  expect(purposes[1]).toBe("replace");
  root.unmount();
});

test("a refused pass stays quiet instead of offering a sign-in that cannot change the verdict", async () => {
  const secret = fixedBytes(79);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmissions: async () => ({
      status: "blocked",
      reason: "pass-refused",
      message:
        "The relay refused to replace this account's registration. Sign in again with the current Account Secret, then retry."
    }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(() => screenText(root).includes("Saving paused"), "the pass-refused status");
  expect(screenText(root)).not.toContain("Sign in again");
  expect(screenText(root)).not.toContain("our servers refused this request");
  expect(buttonContaining(root, "Use this device for your account")).toBeUndefined();
  expect(buttonContaining(root, "Retry")).toBeUndefined();
  root.unmount();
});

test("a reload restores the replace intent for the new owner", async () => {
  const session = installSessionStorage();
  try {
    const secret = fixedBytes(74);
    session.store.setItem(
      REPLACE_INTENT_KEY,
      JSON.stringify({ userId: "user-a", previousOwnerId: "owner-removed" })
    );
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set(accountSecretKey("user-a"), recordFor("user-a", secret));
    const purposes: Array<string | undefined> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return { status: "admitted", mode: "pass" };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        { name: "fake", appOwner: createM1Owner(secret) } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    await pollUntil(() => purposes.length > 0, "the restored admission");
    expect(purposes[0]).toBe("replace");
    // Once the replacement is admitted with no remaining relays, the intent is
    // consumed and no second register admission follows.
    await flush(40);
    expect(purposes).toEqual(["replace"]);
    expect(session.store.getItem(REPLACE_INTENT_KEY)).toBeNull();
    root.unmount();
  } finally {
    session.restore();
  }
});

test("recovery-key restore clears a leftover replace intent", async () => {
  const session = installSessionStorage();
  try {
    session.store.setItem(
      REPLACE_INTENT_KEY,
      JSON.stringify({ userId: "user-a", previousOwnerId: null })
    );
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient([
      { locator: FIXED_LOCATOR, bytes: FIXED_ENVELOPE, version: ENVELOPE_VERSION }
    ]);
    const purposes: Array<string | undefined> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: envelopes,
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return { status: "admitted", mode: "pass" };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(ACCOUNT_SECRET)
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    const input = root.root.findByProps({ "aria-label": "Recovery key" });
    await act(async () => {
      input.props.onChange({ target: { value: formatRecoveryKey(RECOVERY_KEY_TEXT) } });
    });
    await act(async () => {
      buttonContaining(root, "Restore")?.props.onClick();
    });
    await pollUntil(() => purposes.length > 0, "the restored admission");

    expect(purposes[0]).toBe("register");
    expect(session.store.getItem(REPLACE_INTENT_KEY)).toBeNull();
    root.unmount();
  } finally {
    session.restore();
  }
});

test("an account switch does not carry the other account's replace intent", async () => {
  const session = installSessionStorage();
  try {
    const secretA = fixedBytes(75);
    const secretB = fixedBytes(76);
    session.store.setItem(
      REPLACE_INTENT_KEY,
      JSON.stringify({ userId: "user-a", previousOwnerId: null })
    );
    const values = createMemoryAccountSecretKeyValueStore();
    await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secretA));
    await createAccountSecretStore(values, "user-b").save(recordFor("user-b", secretB));
    const entries: Array<{ userId?: string; purpose?: string }> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", { "b@example.test": "user-b" }),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmissions: async (options) => {
        entries.push({ userId: options.appOwner?.id, purpose: options.passPurpose });
        // Keep relay B pending so account A's intent is not consumed before the
        // switch; otherwise the test would pass for the wrong reason.
        return {
          status: "admitted",
          mode: "pass",
          registeredRelays: ["relay-a"],
          pendingRelays: [{ label: "relay-b", message: "down" }]
        };
      },
      relayTargets: [
        { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
        { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
      ],
      relayReady: () => true,
      relayConfigError: null,
      ...runtimePorts(
        { name: "fake", appOwner: createM1Owner(secretA) } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    await pollUntil(() => entries.length > 0, "account A admission");
    expect(entries[0]?.purpose).toBe("replace");
    expect(session.store.getItem(REPLACE_INTENT_KEY)).not.toBeNull();

    await signOut(root);
    await signIn(root, "b@example.test");
    await pollUntil(
      () => entries.some((entry) => entry.userId === createM1Owner(secretB).id),
      "account B admission"
    );
    const forB = entries.filter((entry) => entry.userId === createM1Owner(secretB).id);
    expect(forB.every((entry) => entry.purpose === "register")).toBe(true);
    root.unmount();
  } finally {
    session.restore();
  }
});

test("device removal creates a new workspace as a register, never a replace", async () => {
  const session = installSessionStorage();
  try {
    const secret = fixedBytes(69);
    const owner = createM1Owner(secret);
    const values = createMemoryAccountSecretKeyValueStore();
    await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
    const purposes: Array<string | undefined> = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      generateAccountSecret: () => fixedBytes(70),
      generateRecoveryKey: () => fixedBytes(71),
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return { status: "admitted", mode: "pass" };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      deleteEvoluDatabase: async () => ({ ok: true }),
      deviceCert: {
        mint: async () => {
          throw new DeviceCertError("device_revoked", 403);
        }
      },
      ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
    });

    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the removed-device screen"
    );
    await act(async () => {
      buttonContaining(root, "Delete local data")?.props.onClick();
    });
    await flush(30);
    await act(async () => {
      buttonContaining(root, "Delete local data")?.props.onClick();
    });
    await pollUntil(() => text(root).includes("Start using Cottage"), "onboarding after removal");

    await act(async () => {
      buttonContaining(root, "Create account")?.props.onClick();
    });
    await flush(50);
    const checkbox = root.root
      .findAllByType("input")
      .find((node) => node.props.type === "checkbox");
    await act(async () => {
      checkbox?.props.onChange({ target: { checked: true } });
    });
    await act(async () => {
      buttonContaining(root, "Continue")?.props.onClick();
    });
    await pollUntil(() => purposes.length > 0, "the admission after removal");

    expect(purposes[0]).toBe("register");
    expect(session.store.getItem(REPLACE_INTENT_KEY)).toBeNull();
    root.unmount();
  } finally {
    session.restore();
  }
});

test("the pre-release reset clears the old record and arms a replace for the new owner", async () => {
  const session = installSessionStorage();
  try {
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set("mnemonic:user-a", {
      userId: "user-a",
      mnemonic: "abandon abandon",
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    });
    await values.set("mnemonic:user-b", {
      userId: "user-b",
      mnemonic: "abandon abandon",
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    });
    const purposes: Array<string | undefined> = [];

    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      generateAccountSecret: () => fixedBytes(72),
      generateRecoveryKey: () => fixedBytes(73),
      checkAdmissions: async (options) => {
        purposes.push(options.passPurpose);
        return { status: "admitted", mode: "pass" };
      },
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(fixedBytes(72))
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    expect(text(root)).toContain("This device was set up with an older version of Cottage");
    // The reset is destructive, so the first click only asks.
    await act(async () => {
      buttonContaining(root, "Reset this account and start over")?.props.onClick();
    });
    await flush(30);
    expect(text(root)).toContain("Reset this account?");
    expect(screenText(root)).toContain("Your other devices are signed out and must sign in again");
    expect(screenText(root)).toContain("You'll set up a new account and a new recovery key next");
    expect(await values.get("mnemonic:user-a")).toBeDefined();

    await act(async () => {
      buttonContaining(root, "Reset and start over")?.props.onClick();
    });
    await flush(30);

    expect(await values.get("mnemonic:user-a")).toBeUndefined();
    expect(await values.get("mnemonic:user-b")).toBeDefined();
    expect(text(root)).toContain("Start using Cottage");
    expect(session.store.getItem(REPLACE_INTENT_KEY)).not.toBeNull();

    await act(async () => {
      buttonContaining(root, "Create account")?.props.onClick();
    });
    await flush(50);
    const checkbox = root.root
      .findAllByType("input")
      .find((node) => node.props.type === "checkbox");
    await act(async () => {
      checkbox?.props.onChange({ target: { checked: true } });
    });
    await act(async () => {
      buttonContaining(root, "Continue")?.props.onClick();
    });
    await pollUntil(() => purposes.length > 0, "the admission after the legacy reset");
    expect(purposes[0]).toBe("replace");
    root.unmount();
  } finally {
    session.restore();
  }
});

test("no account strip is rendered before sign-in", async () => {
  const acquired: string[] = [];
  const root = await renderM1App({
    auth: accountAuth(null, {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => createMemoryAccountSecretKeyValueStore(),
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(46))
      } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });

  expect(text(root)).toContain("Sign in");
  expect(text(root)).not.toContain('"data-testid":"m1-identity-card"');
  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(acquired).toEqual([]);
  root.unmount();
});

test("one relay admitted and one pending still starts Evolu with both transports", async () => {
  const secret = fixedBytes(37);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const seen: string[][] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    checkAdmissions: async () => ({
      status: "admitted",
      mode: "pass",
      registeredRelays: ["relay-a"],
      pendingRelays: [{ label: "relay-b", message: "relay B is down" }]
    }),
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    relayWsUrls: ["ws://127.0.0.1:4400/", "ws://127.0.0.1:4410/"],
    relayReady: () => true,
    relayConfigError: null,
    acquireRuntime: async (_owner, wsUrls = []) => {
      seen.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => {}
      };
    }
  });

  await flush(50);
  expect(seen).toEqual([["ws://127.0.0.1:4400/", "ws://127.0.0.1:4410/"]]);
  expect(text(root)).not.toContain("relay-a");
  expect(text(root)).not.toContain("relay B is down");
  root.unmount();
});

test("the runtime is created with certified relay URLs before it dials", async () => {
  const secret = fixedBytes(41);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  let cert = "";
  const seen: string[][] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmissions: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/", "ws://127.0.0.1:4410/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        return { cert, notAfter, enforced: true };
      }
    },
    acquireRuntime: async (_owner, wsUrls = []) => {
      seen.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => {}
      };
    }
  });

  await flush(50);
  expect(seen).toEqual([[`ws://127.0.0.1:4400/${cert}`, `ws://127.0.0.1:4410/${cert}`]]);
  root.unmount();
});

test("a certificate refresh recreates the runtime exactly once with the new URL", async () => {
  const secret = fixedBytes(55);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const certs: string[] = [];
  let mints = 0;
  const seen: string[][] = [];
  const released: number[] = [];
  const base = "ws://127.0.0.1:4400/";

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: [base],
    relayReady: () => true,
    relayConfigError: null,
    // The first certificate reaches its refresh point a second or so after the
    // mint; later mints are long-lived, so the assertion is about one refresh,
    // not a refresh loop.
    certRefreshSkewMs: 3_600_000 - 1_200,
    deviceCert: {
      mint: async (request) => {
        mints += 1;
        const lifetime = mints === 1 ? 3_600 : 86_400;
        const notAfter = Math.floor(Date.now() / 1000) + lifetime;
        const cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        certs.push(cert);
        return { cert, notAfter, enforced: true };
      }
    },
    acquireRuntime: async (_owner, wsUrls = []) => {
      const index = seen.length;
      seen.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => released.push(index)
      };
    }
  });

  await pollUntil(
    () => seen.length >= 2,
    "the refreshed certificate to recreate the runtime",
    5_000
  );
  await flush(300);
  expect(mints).toBe(2);
  expect(seen).toEqual([[`${base}${certs[0]}`], [`${base}${certs[1]}`]]);
  expect(released).toEqual([0]);
  root.unmount();
});

test("a certificate refresh keeps the open chat and draft", async () => {
  const secret = fixedBytes(69);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const runtime = fakeRuntime({
    name: "fake",
    appOwner: owner
  } as unknown as M1EvoluRuntime["evolu"]);
  let mints = 0;
  let acquired = 0;
  const released: number[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    // The first certificate is due one to two seconds after minting, while
    // the chat is open; its refresh changes the certified relay URL. Keep the
    // deadline strictly in the future regardless of the millisecond phase.
    certRefreshSkewMs: 3_600_000 - 2_000,
    deviceCert: {
      mint: async (request) => {
        mints += 1;
        const lifetime = mints === 1 ? 3_600 : 86_400;
        const notAfter = Math.floor(Date.now() / 1000) + lifetime;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    acquireRuntime: async () => {
      const index = acquired;
      acquired += 1;
      return { runtime, release: () => released.push(index) };
    }
  });

  try {
    const messageBox = () => {
      const textarea = root.root
        .findAllByType("textarea")
        .find((node) => node.props["aria-label"] === "Message Cottage");
      expect(textarea).toBeDefined();
      return textarea as import("react-test-renderer").ReactTestInstance;
    };
    await pollUntil(() => acquired === 1, "the first certified runtime");
    await pollUntil(() => root.root.findAllByType("textarea").length > 0, "the open chat");
    await act(async () => {
      messageBox().props.onChange({ target: { value: "unsent draft" } });
    });
    expect(messageBox().props.value).toBe("unsent draft");

    await pollUntil(
      () => acquired >= 2,
      "the refreshed certificate to acquire the runtime with the new URL",
      5_000
    );
    await flush(100);
    expect(mints).toBeGreaterThanOrEqual(2);
    expect(acquired).toBe(2);
    expect(released).toEqual([0]);
    expect(screenText(root)).not.toContain("Opening encrypted history");
    expect(messageBox().props.value).toBe("unsent draft");
  } finally {
    root.unmount();
  }
});

test("a hanging certificate refresh does not recreate the runtime", async () => {
  const secret = fixedBytes(56);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const certs: string[] = [];
  let mints = 0;
  const seen: string[][] = [];
  const released: number[] = [];
  const base = "ws://127.0.0.1:4400/";

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: [base],
    relayReady: () => true,
    relayConfigError: null,
    // The first certificate is due a second after it is minted, so the refresh
    // starts while the app is open; that mint never answers.
    certRefreshSkewMs: 3_600_000 - 900,
    deviceCert: {
      mint: async (request) => {
        mints += 1;
        if (mints > 1) return new Promise(() => {});
        const notAfter = Math.floor(Date.now() / 1000) + 3_600;
        const cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        certs.push(cert);
        return { cert, notAfter, enforced: true };
      }
    },
    acquireRuntime: async (_owner, wsUrls = []) => {
      const index = seen.length;
      seen.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => released.push(index)
      };
    }
  });

  await pollUntil(() => mints >= 2, "the refresh to start", 5_000);
  await flush(200);
  // The mint is in flight, so the runtime and its history stay exactly as they
  // were: one acquire, no release, the same certified URL.
  expect(seen).toEqual([[`${base}${certs[0]}`]]);
  expect(released).toEqual([]);
  expect(mints).toBe(2);
  root.unmount();
});

test("a linked Account Secret reaches the owner-ready state with a quiet account footer", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const client = new AppLinkClient();
  const acquired: string[] = [];
  const captured: StreamOptions[] = [];
  let seenBase = "";
  const preexistingRecord = createDeviceKeyRecord(
    "user-a",
    LINKED_SECRET,
    () => new Date("2026-11-28T12:00:00.000Z")
  );
  const preexistingRow = {
    id: "preexisting-row",
    deviceId: preexistingRecord.deviceId,
    publicKey: preexistingRecord.publicKey,
    credential: preexistingRecord.credential,
    signedAt: preexistingRecord.createdAt,
    revokedAt: null,
    createdAt: preexistingRecord.createdAt,
    updatedAt: null,
    isDeleted: null,
    ownerId: "owner"
  } as unknown as DeviceRow;

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: capturingStream(captured),
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    createLinkClient: (baseUrl) => {
      seenBase = baseUrl;
      return client;
    },
    linkScanCapable: false,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    acquireRuntime: async (appOwner) => {
      acquired.push(appOwner.id);
      const device = deviceEvolu(appOwner, [preexistingRow]);
      return {
        runtime: fakeRuntime(device.evolu),
        release: () => {}
      };
    }
  });

  expect(text(root)).toContain("Start using Cottage");
  const gate = deferred();
  client.waitGate = gate.promise;
  await act(async () => {
    buttonContaining(root, "Link this device")?.props.onClick();
  });
  await flush(20);
  await act(async () => {
    buttonContaining(root, "Show QR code")?.props.onClick();
  });
  await flush(40);

  expect(client.creates).toBe(1);
  expect(client.createdCode).toMatch(/^\d{6}$/);
  expect(client.createdInitiatorPub).not.toBeNull();
  expect(seenBase).toBe("/relay");
  expect(text(root)).toContain(pairInstructions({ role: "new", mode: "present" }).line);
  expect(text(root)).toContain(formatLinkCode(client.createdCode!));
  expect(root.root.findByProps({ "data-testid": "m1-link-overlay" }).props.className).toContain(
    "overflow-y-auto"
  );
  expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
  expect(acquired).toEqual([]);

  gate.resolve();
  await flush(100);
  expect(client.waitCalls).toBe(2);
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-link-words" })).split(" ")
  ).toHaveLength(5);

  await act(async () => {
    buttonContaining(root, "They match")?.props.onClick();
  });
  await flush(150);

  expect(acquired).toEqual([createM1Owner(LINKED_SECRET).id]);
  const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
  expect(stored.accountSecret).toBe(toBase64Url(LINKED_SECRET));
  expect(stored.locator).toBeNull();
  expect(stored.acknowledgedAt).not.toBeNull();
  expect(text(root)).not.toContain("Account secret stored for this account");
  expect(text(root)).not.toContain("You're in. Your threads will appear in a moment.");
  expect(text(root)).not.toContain(pairInstructions({ role: "new", mode: "present" }).line);
  await sendMessage(root, "linked turn", () => captured.length === 1);
  expect(captured).toHaveLength(1);
  expect(captured[0]?.cacheSecret).toBe(deriveTinfoilCacheSecret(LINKED_SECRET));

  expect(text(root)).not.toContain("1 verified device");
  expect(text(root)).not.toContain("Manage devices");
  await openHosts(root);
  // Hosts is the identity/security home; linking lives there, not in Settings.
  expect(root.root.findAllByProps({ "data-testid": "m1-hosts-page" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-devices-overlay" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-add-device-overlay" })).toHaveLength(0);
  expect(text(root)).toContain("Link a device");
  root.unmount();
});

test("a late link wait after sign-out cannot write an Account Secret", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const client = new AppLinkClient();
  const gate = deferred();
  client.waitGate = gate.promise;
  const acquired: string[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    createLinkClient: () => client,
    linkScanCapable: false,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    acquireRuntime: async (appOwner) => {
      acquired.push(appOwner.id);
      const device = deviceEvolu(appOwner);
      return { runtime: fakeRuntime(device.evolu), release: () => {} };
    }
  });

  await act(async () => {
    buttonContaining(root, "Link this device")?.props.onClick();
  });
  await flush(20);
  await act(async () => {
    buttonContaining(root, "Show QR code")?.props.onClick();
  });
  await flush(20);
  expect(client.creates).toBe(1);
  expect(text(root)).toContain(QR_REVEAL_WARNING);

  await signOut(root);
  await flush(20);
  expect(client.waitSignals[0]?.aborted).toBe(true);

  gate.resolve();
  await flush(50);

  expect(client.joins).toBe(0);
  expect(client.sent).toBe(0);
  expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
  expect(acquired).toEqual([]);
  expect(text(root)).not.toContain("Account secret stored for this account");
  root.unmount();
});

test("the new-device screen honours the linkScanCapable seam", async () => {
  const renderOnboarding = async (linkScanCapable: boolean) => {
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      createLinkClient: () => new LinkRelayHarness(),
      linkScanCapable,
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      acquireRuntime: async () => {
        const device = deviceEvolu(createM1Owner(fixedBytes(210)));
        return { runtime: fakeRuntime(device.evolu), release: () => {} };
      }
    });
    await act(async () => {
      buttonContaining(root, "Link this device")?.props.onClick();
    });
    await flush(20);
    return root;
  };

  const scan = await renderOnboarding(true);
  try {
    expect(screenText(scan)).toContain(pairInstructions({ role: "new", mode: "scan" }).line);
    const scanButtons = scan.root.findAllByType("button").map((node) => visibleText(node));
    expect(scanButtons).toContain("Show QR code instead");
    expect(scanButtons).not.toContain("Show QR code");
  } finally {
    scan.unmount();
  }

  const present = await renderOnboarding(false);
  try {
    expect(screenText(present)).toContain(pairInstructions({ role: "new", mode: "present" }).line);
    expect(screenText(present)).toContain(QR_REVEAL_WARNING);
    expect(buttonContaining(present, "Show QR code")).toBeUndefined();
  } finally {
    present.unmount();
  }
});

test("the account menu opens the approving device screen and returns focus on close", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const secret = fixedBytes(201);
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const relay = new LinkRelayHarness();
  const { root } = await renderReadyDevice({
    userId: "user-a",
    values,
    secret,
    linkClient: relay
  });
  const focused: string[] = [];
  const returnTarget = {
    isConnected: true,
    focus: () => focused.push("add-device")
  } as unknown as HTMLElement;

  try {
    await openHosts(root);
    expect(screenText(root)).toContain("Link a device");
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-page" })).toHaveLength(1);

    await act(async () => {
      buttonContaining(root, "Link a device")?.props.onClick({ currentTarget: returnTarget });
    });
    await flush(10);

    const overlay = root.root.findByProps({ "data-testid": "m1-add-device-overlay" });
    expect(overlay.props.role).toBe("dialog");
    expect(overlay.props["aria-modal"]).toBe("true");
    expect(overlay.props["aria-labelledby"]).toBe("m1-add-device-title");
    expect(screenText(root)).toContain(
      pairInstructions({ role: "existing", mode: "present" }).line
    );
    // Hosts stays mounted behind the overlay, so the row that opened it is
    // still the focus target when the overlay closes.
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-page" })).toHaveLength(1);

    await act(async () => {
      const label = (node: import("react-test-renderer").ReactTestInstance): string =>
        node.children.map((child) => (typeof child === "string" ? child : label(child))).join(" ");
      const cancel = overlay
        .findAllByType("button")
        .find((node) => label(node).trim() === "Cancel");
      cancel?.props.onClick();
    });
    await flush(10);

    expect(root.root.findAllByProps({ "data-testid": "m1-add-device-overlay" })).toHaveLength(0);
    expect(focused).toEqual(["add-device"]);
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-page" })).toHaveLength(1);
    expect(relay.lookups).toBe(0);
  } finally {
    root.unmount();
  }
});

test("the Link a device action is unavailable when relay sync is not configured", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const secret = fixedBytes(205);
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const acquired: string[] = [];
  const device = deviceEvolu(createM1Owner(secret));

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => false,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: "Relay sync is not configured for this build.",
    createLinkClient: () => new LinkRelayHarness(),
    linkScanCapable: false,
    acquireRuntime: async (appOwner) => {
      acquired.push(appOwner.id);
      return { runtime: fakeRuntime(device.evolu), release: () => {} };
    }
  });

  try {
    await flush(30);
    expect(isAddDeviceAvailable()).toBe(false);
    expect(screenText(root)).not.toContain("Link a device");
  } finally {
    root.unmount();
  }
});

test("an approving device links a new device that registers its credential", async () => {
  const approvingValues = createMemoryAccountSecretKeyValueStore();
  const newValues = createMemoryAccountSecretKeyValueStore();
  const approvingSecret = fixedBytes(202);
  await createAccountSecretStore(approvingValues, "user-a").save(
    recordFor("user-a", approvingSecret)
  );
  const relay = new LinkRelayHarness();
  const approver = await renderReadyDevice({
    userId: "user-a",
    values: approvingValues,
    secret: approvingSecret,
    linkClient: withoutCreating(relay)
  });

  const acquiredNew: string[] = [];
  const newDevice = deviceEvolu(createM1Owner(approvingSecret));
  const rootNew = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => newValues,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    createLinkClient: () => relay,
    linkScanCapable: false,
    acquireRuntime: async (appOwner) => {
      acquiredNew.push(appOwner.id);
      return { runtime: fakeRuntime(newDevice.evolu), release: () => {} };
    }
  });

  try {
    const linkButton = await waitFor(
      () => buttonContaining(rootNew, "Link this device"),
      "the new device onboarding"
    );
    await act(async () => {
      linkButton.props.onClick();
    });
    await flush(20);
    await act(async () => {
      buttonContaining(rootNew, "Show QR code")?.props.onClick();
    });
    await pollUntil(() => relay.code !== null, "the new device link session");

    await openHosts(approver.root);
    const addDevice = await waitFor(
      () => buttonContaining(approver.root, "Link a device"),
      "the Link a device action"
    );
    await act(async () => {
      addDevice.props.onClick({ currentTarget: null });
    });
    await flush(10);
    await enterLinkCode(approver.root, relay.code!);

    expect(relay.joins).toBe(1);
    const wordsOnApprover = visibleText(
      approver.root.root.findByProps({ "data-testid": "m1-link-words" })
    );
    const wordsOnNew = visibleText(rootNew.root.findByProps({ "data-testid": "m1-link-words" }));
    expect(wordsOnApprover.split(" ")).toHaveLength(5);
    expect(wordsOnNew).toBe(wordsOnApprover);

    await act(async () => {
      buttonContaining(approver.root, "They match")?.props.onClick();
    });
    await flush(30);
    expect(relay.secrets).toBe(1);
    expect(screenText(approver.root)).toContain("Linked.");

    const keep = await waitFor(
      () => buttonContaining(rootNew, "They match"),
      "the new device keep button"
    );
    await act(async () => {
      keep.props.onClick();
    });
    await flush(120);

    expect(acquiredNew).toEqual([createM1Owner(approvingSecret).id]);
    const stored = (await createAccountSecretStore(
      newValues,
      "user-a"
    ).load()) as AccountSecretRecord | null;
    expect(stored?.accountSecret).toBe(toBase64Url(approvingSecret));
    expect(stored?.locator).toBeNull();
    expect(stored?.acknowledgedAt).not.toBeNull();

    await pollUntil(() => newDevice.rows.length > 0, "the new device credential registration");
    expect(newDevice.rows).toHaveLength(1);
    const registered = newDevice.rows[0]!;
    const registeredId = registered.deviceId ?? "";
    expect(registered.revokedAt).toBeNull();
    expect(registeredId).toBe(registered.publicKey ?? "");
    expect(registeredId.length).toBeGreaterThan(0);
    expect(screenText(rootNew)).not.toContain("Account secret stored for this account");

    const approvingRecord = (await createAccountSecretStore(
      approvingValues,
      "user-a"
    ).load()) as AccountSecretRecord;
    expect(approvingRecord.accountSecret).toBe(toBase64Url(approvingSecret));
  } finally {
    approver.root.unmount();
    rootNew.unmount();
  }
});

test("a corrupted presenter confirmation fails closed on the new device and registers nothing", async () => {
  const approvingValues = createMemoryAccountSecretKeyValueStore();
  const newValues = createMemoryAccountSecretKeyValueStore();
  const approvingSecret = fixedBytes(203);
  await createAccountSecretStore(approvingValues, "user-a").save(
    recordFor("user-a", approvingSecret)
  );
  const relay = new LinkRelayHarness();
  const approver = await renderReadyDevice({
    userId: "user-a",
    values: approvingValues,
    secret: approvingSecret,
    linkClient: withoutCreating(relay)
  });

  const acquiredNew: string[] = [];
  const newDevice = deviceEvolu(createM1Owner(approvingSecret));
  const rootNew = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => newValues,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    createLinkClient: () => relay,
    linkScanCapable: false,
    acquireRuntime: async (appOwner) => {
      acquiredNew.push(appOwner.id);
      return { runtime: fakeRuntime(newDevice.evolu), release: () => {} };
    }
  });

  try {
    const linkButton = await waitFor(
      () => buttonContaining(rootNew, "Link this device"),
      "the new device onboarding"
    );
    await act(async () => {
      linkButton.props.onClick();
    });
    await flush(20);
    await act(async () => {
      buttonContaining(rootNew, "Show QR code")?.props.onClick();
    });
    await pollUntil(() => relay.code !== null, "the new device link session");

    await openHosts(approver.root);
    const addDevice = await waitFor(
      () => buttonContaining(approver.root, "Link a device"),
      "the Link a device action"
    );
    await act(async () => {
      addDevice.props.onClick({ currentTarget: null });
    });
    await flush(10);
    await enterLinkCode(approver.root, relay.code!);
    expect(rootNew.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(1);

    // The approving device confirmed the real key at join. Corrupting the
    // confirmation in flight must stop the new device before it stores.
    relay.corruptPresenterConfirm = true;
    await act(async () => {
      buttonContaining(approver.root, "They match")?.props.onClick();
    });
    await flush(30);
    expect(relay.secrets).toBe(1);

    await pollUntil(
      () => screenText(rootNew).includes("We couldn't confirm the link. Start again."),
      "the new device to reject the corrupted confirmation"
    );
    expect(await createAccountSecretStore(newValues, "user-a").load()).toBeNull();
    expect(acquiredNew).toEqual([]);
    expect(newDevice.rows).toHaveLength(0);

    const approvingRecord = (await createAccountSecretStore(
      approvingValues,
      "user-a"
    ).load()) as AccountSecretRecord | null;
    expect(approvingRecord?.accountSecret).toBe(toBase64Url(approvingSecret));
  } finally {
    approver.root.unmount();
    rootNew.unmount();
  }
});

test("cancelling the approving screen sends nothing and keeps no partial state", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const secret = fixedBytes(204);
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const relay = new LinkRelayHarness();
  const { root, device } = await renderReadyDevice({
    userId: "user-a",
    values,
    secret,
    linkClient: relay
  });

  try {
    await openHosts(root);
    await act(async () => {
      buttonContaining(root, "Link a device")?.props.onClick({ currentTarget: null });
    });
    await flush(10);
    await act(async () => {
      buttonContaining(root, "Show QR code")?.props.onClick();
    });
    await pollUntil(() => relay.code !== null, "the approving link session");
    await act(async () => {
      await joinAsScanner(relay, "code");
    });
    await flush(30);

    expect(relay.joins).toBe(1);
    expect(screenText(root)).toContain("Do these words match?");
    expect(relay.secrets).toBe(0);

    await act(async () => {
      buttonContaining(root, "They don't match")?.props.onClick();
    });
    await flush(10);

    expect(root.root.findAllByProps({ "data-testid": "m1-add-device-overlay" })).toHaveLength(0);
    // Joining a session is a transient relay record that expires; no secret was
    // sealed, no credential was written, and the approving record is unchanged.
    expect(relay.secrets).toBe(0);
    expect(device.rows).toHaveLength(1);
    const record = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
    expect(record.accountSecret).toBe(toBase64Url(secret));

    await openHosts(root);
    await act(async () => {
      buttonContaining(root, "Link a device")?.props.onClick({ currentTarget: null });
    });
    await flush(10);
    expect(screenText(root)).toContain(
      pairInstructions({ role: "existing", mode: "present" }).line
    );
    expect(screenText(root)).not.toContain("Do these words match?");
  } finally {
    root.unmount();
  }
});

test("two concurrent onboarding flows keep the first workspace", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const secretA = fixedBytes(71);
  const secretB = fixedBytes(72);
  const recoveryA = fixedBytes(73);
  const recoveryB = fixedBytes(74);
  const envelopesA = memoryEnvelopeClient();
  const envelopesB = memoryEnvelopeClient();
  const acquiredA: string[] = [];
  const acquiredB: string[] = [];
  const auth = accountAuth("user-a", {});

  const rootA = await renderM1App({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: envelopesA,
    generateAccountSecret: () => secretA,
    generateRecoveryKey: () => recoveryA,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: createM1Owner(secretA) } as unknown as M1EvoluRuntime["evolu"],
      acquiredA
    )
  });
  const rootB = await renderM1App({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: envelopesB,
    generateAccountSecret: () => secretB,
    generateRecoveryKey: () => recoveryB,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: createM1Owner(secretB) } as unknown as M1EvoluRuntime["evolu"],
      acquiredB
    )
  });

  expect(text(rootA)).toContain("Start using Cottage");
  expect(text(rootB)).toContain("Start using Cottage");

  await act(async () => {
    buttonContaining(rootA, "Create account")?.props.onClick();
  });
  await flush(60);
  expect((await createAccountSecretStore(values, "user-a").load())?.accountSecret).toBe(
    toBase64Url(secretA)
  );

  const checkbox = rootA.root.findAllByType("input").find((node) => node.props.type === "checkbox");
  await act(async () => {
    checkbox?.props.onChange({ target: { checked: true } });
  });
  await act(async () => {
    buttonContaining(rootA, "Continue")?.props.onClick();
  });
  await flush(80);

  await act(async () => {
    buttonContaining(rootB, "Create account")?.props.onClick();
  });
  await flush(60);

  expect((await createAccountSecretStore(values, "user-a").load())?.accountSecret).toBe(
    toBase64Url(secretA)
  );
  expect(text(rootB)).toContain("Start using Cottage");
  expect(text(rootB)).toContain("is already set up for this account");
  expect(text(rootB)).not.toContain("Save your recovery key");
  expect(envelopesB.records.size).toBe(0);
  expect(acquiredA).toEqual([createM1Owner(secretA).id]);
  expect(acquiredB).toEqual([]);
  rootA.unmount();
  rootB.unmount();
});

test("a stale corrupt tab cannot clear another tab's new record", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey("user-a"), {
    userId: "user-a",
    accountSecret: "not-a-secret",
    locator: FIXED_LOCATOR,
    envelopeVersion: ENVELOPE_VERSION,
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: "2026-11-28T12:00:00.000Z"
  });
  const acquired: string[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(84))
      } as unknown as M1EvoluRuntime["evolu"],
      acquired
    )
  });
  expect(text(root)).toContain("Cottage can't unlock this device");

  const newSecret = fixedBytes(85);
  await values.set(accountSecretKey("user-a"), recordFor("user-a", newSecret));
  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(20);
  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(40);

  const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
  expect(stored.accountSecret).toBe(toBase64Url(newSecret));
  expect(text(root)).toContain("changed in another tab");
  expect(text(root)).toContain("Cottage can't unlock this device");
  expect(acquired).toEqual([]);
  root.unmount();
});

test("a stale needs-confirmation tab cannot clear a newer owner record", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const oldSecret = fixedBytes(86);
  await values.set(accountSecretKey("user-a"), {
    ...recordFor("user-a", oldSecret),
    acknowledgedAt: null
  });

  const root = await renderM1App({
    auth: accountAuthAs("user-a", "ada@example.com"),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(oldSecret)
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });
  expect(text(root)).toContain("Recovery key not confirmed");
  expect(text(root)).toContain("Start over");
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-owner-email" }))).toContain(
    "ada@example.com"
  );

  const newSecret = fixedBytes(87);
  await values.set(accountSecretKey("user-a"), recordFor("user-a", newSecret));
  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(20);
  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(40);

  const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
  expect(stored.accountSecret).toBe(toBase64Url(newSecret));
  expect(text(root)).toContain("changed in another tab");
  expect(text(root)).toContain("Recovery key not confirmed");
  root.unmount();
});

test("the owner gate names the signed-in account and keeps the address out of logs", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const address = "ada@example.com";
  const base = accountAuth("user-a", {});
  const logWrites: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const key of ["log", "warn", "error"] as const) {
    console[key] = (...args: unknown[]) => logWrites.push(args.map(String).join(" "));
  }

  try {
    const root = await renderM1App({
      auth: {
        ...base,
        getSession: async () => ({ userId: "user-a", entitled: true, email: address })
      },
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(fixedBytes(88))
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    });

    expect(text(root)).toContain("Start using Cottage");
    const account = root.root.findByProps({ "data-testid": "m1-owner-email" });
    expect(visibleText(account)).toContain(address);
    expect(visibleText(account)).toContain("Signed in as");
    // Display-only: the address is not a diagnostic and never reaches a log.
    expect(logWrites.join("\n")).not.toContain(address);
    root.unmount();
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
});

test("the owner gate shows no address when the session carries none", async () => {
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => createMemoryAccountSecretKeyValueStore(),
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(89))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  expect(text(root)).toContain("Start using Cottage");
  expect(root.root.findAllByProps({ "data-testid": "m1-owner-email" })).toHaveLength(0);
  root.unmount();
});

test("a stalled owner storage open admits it is taking longer and offers a way out", async () => {
  const stalled = {
    get: () => new Promise<unknown>(() => {}),
    set: async () => {},
    delete: async () => {}
  };

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => stalled,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    // Wide enough that the "not yet" assertion below cannot race the notice:
    // the 20ms this used to be is shorter than a render on a loaded CI runner.
    gateSlowMs: 400,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(90))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  // The step is announced, not just drawn.
  expect(text(root)).toContain("Opening your account");
  const status = root.root.findByProps({ "data-testid": "m1-gate-status" });
  expect(status.props.role).toBe("status");
  expect(status.props["aria-live"]).toBe("polite");
  expect(text(root)).not.toContain("taking longer than usual");

  await pollUntil(() => text(root).includes("taking longer than usual"), "the slow-gate notice");
  expect(text(root)).toContain("This is taking longer than usual. Your account hasn't opened yet.");
  expect(buttonContaining(root, "Reload")).toBeDefined();
  root.unmount();
});

test("a stalled relay admission keeps the workspace readable and retries in the background", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey("user-a"), recordFor("user-a", fixedBytes(91)));
  let checks = 0;
  const stall = (): Promise<never> => {
    checks += 1;
    return new Promise<never>(() => {});
  };

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmissions: stall,
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    gateSlowMs: 20,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(91))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  // Admission is a background round-trip. The database is already open, so the
  // shell and its history are visible and the composer stays quiet while the
  // relay has not answered.
  expect(text(root)).toContain("m1-composer");
  expect(screenText(root)).not.toContain("Not syncing until this device is admitted");
  expect(buttonContaining(root, "Retry")).toBeUndefined();
  expect(checks).toBe(1);
  root.unmount();
});

test("cancelling the corrupt reset keeps the record and closes the confirmation", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey("user-a"), {
    userId: "user-a",
    accountSecret: "not-a-secret",
    locator: FIXED_LOCATOR,
    envelopeVersion: ENVELOPE_VERSION,
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: "2026-11-28T12:00:00.000Z"
  });

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(92))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(20);

  const dialog = root.root.findByProps({ role: "alertdialog" });
  expect(dialog.props["aria-modal"]).toBe("true");
  expect(visibleText(dialog)).toContain("It can't be undone.");

  await act(async () => {
    buttonContaining(root, "Keep record")?.props.onClick();
  });
  await flush(20);

  expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
  expect(text(root)).toContain("Cottage can't unlock this device");
  expect(await values.get("accountSecret:user-a")).toBeDefined();
  root.unmount();
});

/** A stored Account Secret that cannot parse, so the gate is `corrupt`. */
async function corruptAccountSecretStore(): Promise<AccountSecretKeyValueStore> {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey("user-a"), {
    userId: "user-a",
    accountSecret: "not-a-secret",
    locator: FIXED_LOCATOR,
    envelopeVersion: ENVELOPE_VERSION,
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: "2026-11-28T12:00:00.000Z"
  });
  return values;
}

function renderCorruptGate(options: {
  readonly values: AccountSecretKeyValueStore;
  readonly auth?: AuthPort;
  readonly createNodeMock?: (element: ReactElement) => unknown;
}): Promise<ReactTestRenderer> {
  return renderM1App(
    {
      auth: options.auth ?? accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => options.values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(fixedBytes(92))
        } as unknown as M1EvoluRuntime["evolu"],
        []
      )
    },
    { createNodeMock: options.createNodeMock }
  );
}

test("the owner gate renders inside the M1 token root", async () => {
  const root = await renderCorruptGate({ values: await corruptAccountSecretStore() });

  // Storybook wraps every story in `data-m1-app`, which hides a gate that the
  // real shell renders outside the token scope. The gate's own `<main>` has to
  // carry it: `--m1-danger` and `--m1-danger-soft` do not resolve otherwise,
  // and the danger buttons render transparent.
  const gate = root.root.findByProps({ "data-testid": "m1-owner-gate" });
  expect(gate.type).toBe("main");
  expect(gate.props["data-m1-app"]).toBe(true);
  root.unmount();
});

test("the corrupt and legacy resets name the account they affect", async () => {
  const address = "ada@example.com";

  const corrupt = await renderCorruptGate({
    values: await corruptAccountSecretStore(),
    auth: accountAuthAs("user-a", address)
  });
  expect(visibleText(corrupt.root.findByProps({ "data-testid": "m1-owner-email" }))).toContain(
    address
  );
  corrupt.unmount();

  const legacyValues = createMemoryAccountSecretKeyValueStore();
  await legacyValues.set("mnemonic:user-a", {
    userId: "user-a",
    mnemonic: "abandon abandon",
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: "2026-11-28T12:00:00.000Z"
  });
  const legacy = await renderM1App({
    auth: accountAuthAs("user-a", address),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => legacyValues,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      {
        name: "fake",
        appOwner: createM1Owner(fixedBytes(93))
      } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });
  expect(text(legacy)).toContain("This device was set up with an older version of Cottage");
  expect(visibleText(legacy.root.findByProps({ "data-testid": "m1-owner-email" }))).toContain(
    address
  );
  legacy.unmount();
});

test("the recovery-key gate keeps the account address off the save card", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const secret = fixedBytes(94);
  const recovery = fixedBytes(95);

  const root = await renderM1App({
    auth: accountAuthAs("user-a", "ada@example.com"),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    generateAccountSecret: () => secret,
    generateRecoveryKey: () => recovery,
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: createM1Owner(secret) } as unknown as M1EvoluRuntime["evolu"],
      []
    )
  });

  await act(async () => {
    buttonContaining(root, "Create account")?.props.onClick();
  });
  await flush(50);

  expect(text(root)).toContain("Save your recovery key");
  expect(text(root)).not.toContain("Signed in as");
  expect(text(root)).not.toContain("ada@example.com");
  expect(root.root.findAllByProps({ "data-testid": "m1-owner-email" })).toHaveLength(0);
  root.unmount();
});

test("the recovery-key surface traps Tab, leaves portalled dialog keys alone, and returns focus", async () => {
  const mock = gateSurfaceMock();
  const restoreDocument = useFakeDocument(mock.active);

  try {
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <RecoveryKeyReveal
          recoveryKey={RECOVERY_KEY_TEXT}
          envelopeSaved
          envelopeError={null}
          envelopeWarning={null}
          onRetryEnvelope={() => {}}
          onConfirm={() => {}}
          busy={false}
        />,
        { createNodeMock: mock.createNodeMock }
      );
    });

    // The covered shell is inert; the column that carries the surface is not.
    expect(mock.header.inert).toBe(true);
    expect(mock.column.inert).toBe(false);
    // The surface takes focus on mount, so the gate is announced.
    expect(mock.active.current).toBe(mock.surface);

    const surfaceElement = root.root.findByProps({ "data-m1-app": true, tabIndex: -1 });
    const pressTab = (target: FakeNode, shiftKey = false): number => {
      let prevented = 0;
      act(() =>
        surfaceElement.props.onKeyDown({
          key: "Tab",
          shiftKey,
          target,
          preventDefault: () => {
            prevented += 1;
          },
          stopPropagation: () => {}
        })
      );
      return prevented;
    };

    // Tab from the surface enters the first control, cycles, and wraps.
    expect(pressTab(mock.surface)).toBe(1);
    expect(mock.active.current).toBe(mock.controls[0]);
    pressTab(mock.controls[0]);
    expect(mock.active.current).toBe(mock.controls[1]);
    pressTab(mock.controls[1]);
    expect(mock.active.current).toBe(mock.controls[2]);
    // Last control wraps to the first.
    pressTab(mock.controls[2]);
    expect(mock.active.current).toBe(mock.controls[0]);
    // First control wraps backwards to the last.
    pressTab(mock.controls[0], true);
    expect(mock.active.current).toBe(mock.controls[2]);

    // A portalled dialog is a React child of this surface but a DOM child of
    // `document.body`. Its keys bubble through the React tree; the surface
    // must not claim them, or mid-dialog Tab jumps to the page behind.
    const dialogButton = fakeNode("dialog-button", mock.active, mock.focused);
    expect(pressTab(dialogButton)).toBe(0);
    expect(mock.active.current).toBe(mock.controls[2]);

    await act(async () => root.unmount());
    expect(mock.header.inert).toBe(false);
    expect(mock.active.current).toBe(mock.previous);
  } finally {
    restoreDocument();
  }
});

/** The recovery-key block's save control. Its visible text is the state. */
function recoverySave(root: ReactTestRenderer) {
  return root.root.findByProps({ "data-testid": "m1-recovery-save" });
}

/** A recovery-key action that carries a stable label, like Copy. */
function recoveryAction(root: ReactTestRenderer, label: string) {
  return root.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

/** The save control's rendered label, with the icon's empty children collapsed. */
function saveLabel(root: ReactTestRenderer): string {
  return visibleText(recoverySave(root)).replace(/\s+/g, " ").trim();
}

/** The outcome sentence under the controls; empty while the card is idle. */
function saveStatus(root: ReactTestRenderer): string {
  return visibleText(root.root.findByProps({ "data-testid": "m1-recovery-save-status" })).trim();
}

type DownloadRecorder = {
  readonly downloads: Array<{
    readonly href: string;
    readonly download: string;
    readonly rel: string;
  }>;
  readonly blobs: Blob[];
  restore(): void;
};

/**
 * `react-test-renderer` has no DOM, and the download needs a document and object
 * URLs. The stub records the anchor the block clicks and can refuse it the way a
 * blocked download surfaces: a throw.
 */
function stubRecoveryKeyDownload(options: { readonly refuse?: boolean } = {}): DownloadRecorder {
  const globals = globalThis as { document?: unknown };
  const previousDocument = globals.document;
  const createObjectURL = URL.createObjectURL;
  const revokeObjectURL = URL.revokeObjectURL;

  const downloads: DownloadRecorder["downloads"] = [];
  const blobs: Blob[] = [];

  URL.createObjectURL = (blob: Blob | MediaSource) => {
    if (options.refuse === true) throw new Error("downloads are blocked");
    blobs.push(blob as Blob);
    return "blob:cottage-recovery-key";
  };
  URL.revokeObjectURL = () => {};

  const anchor = {
    href: "",
    download: "",
    rel: "",
    click: () => {
      downloads.push({ href: anchor.href, download: anchor.download, rel: anchor.rel });
    },
    remove: () => {}
  };

  globals.document = {
    createElement: (tag: string) => {
      expect(tag).toBe("a");
      return anchor;
    },
    body: { append: () => {} }
  };

  return {
    downloads,
    blobs,
    restore: () => {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
    }
  };
}

async function renderRecoveryKeyReveal(
  options: {
    readonly recoveryKey?: string;
    readonly save?: (file: ExportFile) => Promise<RecoverySaveOutcome>;
    readonly initialSave?: RecoverySaveOutcome;
  } = {}
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <RecoveryKeyReveal
        recoveryKey={options.recoveryKey ?? RECOVERY_KEY_TEXT}
        envelopeSaved
        envelopeError={null}
        envelopeWarning={null}
        onRetryEnvelope={() => {}}
        onConfirm={() => {}}
        busy={false}
        save={options.save}
        initialSave={options.initialSave}
      />,
      { createNodeMock: () => null }
    );
  });
  return root;
}

test("the recovery-key save card drops onboarding chrome over the blurred chat backdrop", async () => {
  const root = await renderRecoveryKeyReveal();

  try {
    const rendered = text(root);
    expect(rendered).toContain("Save your recovery key");
    expect(rendered).toContain("This file is not encrypted. Keep the recovery key offline.");
    expect(rendered).toContain("I saved it");
    expect(rendered).toContain("Continue");
    expect(rendered).not.toContain("Start over");
    expect(rendered).not.toContain("Signed in as");
    expect(rendered).not.toContain("Save this key. You'll need it if you lose your devices.");
    expect(root.root.findAllByProps({ "aria-current": "step" })).toHaveLength(0);
    const backdrop = root.root.findByProps({ "data-testid": "m1-recovery-backdrop" });
    expect(backdrop.props["aria-hidden"]).toBe("true");
    expect(visibleText(backdrop).trim()).toBe("");
  } finally {
    await act(async () => root.unmount());
  }
});

/**
 * A save that has not finished. The test owns the resolution, so the label can
 * be read while the write is genuinely pending rather than after a microtask
 * that React already batched away.
 */
function deferredSave(): {
  readonly save: (file: ExportFile) => Promise<RecoverySaveOutcome>;
  readonly settle: (outcome: RecoverySaveOutcome) => void;
} {
  let settle!: (outcome: RecoverySaveOutcome) => void;
  const pending = new Promise<RecoverySaveOutcome>((resolve) => {
    settle = resolve;
  });
  return { save: () => pending, settle };
}

test("Save file claims nothing until the write resolves", async () => {
  const { save, settle } = deferredSave();
  const root = await renderRecoveryKeyReveal({ save });

  try {
    expect(saveLabel(root)).toBe("Save file");
    expect(saveStatus(root)).toBe("");
    expect(text(root)).toContain("This file is not encrypted. Keep the recovery key offline.");

    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    // The promise is still unresolved, so the only honest state is in flight.
    // Setting "saved" before the await fails here: React has flushed the click
    // handler's own commits, and the write has not.
    expect(saveLabel(root)).toBe("Saving…");
    expect(saveStatus(root)).toBe("");
    expect(recoverySave(root).props.disabled).toBe(true);
    expect(recoverySave(root).props["aria-label"]).toBe("Recovery key: Saving…");

    await act(async () => {
      settle({ kind: "saved" });
      await flush(0);
    });

    expect(saveLabel(root)).toBe("Saved");
    expect(saveStatus(root)).toBe("Recovery key saved to a file.");
    expect(recoverySave(root).props.disabled).toBe(false);
    // WCAG 2.5.3: the visible label is part of the accessible name in every
    // state, so voice control can say what is on screen.
    expect(recoverySave(root).props["aria-label"]).toBe("Recovery key: Saved");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a second tap while a save is in flight starts nothing", async () => {
  let calls = 0;
  let settle!: (outcome: RecoverySaveOutcome) => void;
  const pending = new Promise<RecoverySaveOutcome>((resolve) => {
    settle = resolve;
  });
  const save = async (): Promise<RecoverySaveOutcome> => {
    calls += 1;
    return pending;
  };
  const root = await renderRecoveryKeyReveal({ save });

  try {
    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    await act(async () => {
      // The button is disabled and the handler refuses a second write, so the
      // shell never sees a second dialog or `share-open`.
      recoverySave(root).props.onClick();
      await flush(0);
    });

    expect(calls).toBe(1);

    await act(async () => {
      settle({ kind: "cancelled" });
      await flush(0);
    });
  } finally {
    await act(async () => root.unmount());
  }
});

/**
 * A save backed by the browser adapter, mapped the way production maps it.
 * `react-test-renderer` has no platform, so the test names the mechanism.
 */
async function webSave(file: ExportFile): Promise<RecoverySaveOutcome> {
  const result = await createWebFilePort().save(file);
  switch (result.status) {
    case "saved":
      return { kind: "saved" };
    case "shared":
      return { kind: "shared" };
    case "requested":
      return { kind: "requested" };
    case "cancelled":
      return { kind: "cancelled" };
    default:
      return { kind: "failed", reason: result.reason };
  }
}

test("the recovery-key save sends the card's file through the port", async () => {
  const files: ExportFile[] = [];
  const root = await renderRecoveryKeyReveal({
    save: async (file) => {
      files.push(file);
      return { kind: "saved" };
    }
  });

  try {
    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    expect(files).toHaveLength(1);
    expect(files[0]?.fileName).toBe("cottage-recovery-key.txt");
    expect(files[0]?.mime).toContain("text/plain");
    expect(files[0]?.parts.join("")).toContain("Cottage recovery key");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a browser download is reported as requested, never as saved", async () => {
  // The real save path, end to end: the web `FilePort` adapter. The browser
  // owns the download once the click is dispatched, so the card may not claim
  // the bytes landed.
  const root = await renderRecoveryKeyReveal({ save: webSave });
  const stub = stubRecoveryKeyDownload();

  try {
    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    expect(saveLabel(root)).toBe("Save file");
    expect(saveStatus(root)).toBe(
      "Download requested. If no file appears, your browser blocked it."
    );
    expect(text(root)).not.toContain("Recovery key saved to a file.");

    expect(stub.downloads).toEqual([
      { href: "blob:cottage-recovery-key", download: "cottage-recovery-key.txt", rel: "noopener" }
    ]);

    const written = await stub.blobs[0].text();
    expect(written).toContain("Cottage recovery key");
    expect(written).toContain(formatRecoveryKey(RECOVERY_KEY_TEXT));
    expect(written).toContain("This file is not encrypted.");
  } finally {
    stub.restore();
    await act(async () => root.unmount());
  }
});

test("a blocked download refuses the save instead of claiming one", async () => {
  const root = await renderRecoveryKeyReveal({ save: webSave });
  const stub = stubRecoveryKeyDownload({ refuse: true });

  try {
    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    expect(stub.downloads).toHaveLength(0);
    expect(saveLabel(root)).toBe("Couldn't save");
    expect(saveStatus(root)).toBe("The browser blocked the download.");
    expect(text(root)).not.toContain("Recovery key saved to a file.");

    // Copy stays available as the fallback.
    expect(recoveryAction(root, "Copy recovery key")).toBeDefined();
  } finally {
    stub.restore();
    await act(async () => root.unmount());
  }
});

test("a dismissed desktop dialog says nothing was written", async () => {
  const root = await renderRecoveryKeyReveal({ save: async () => ({ kind: "cancelled" }) });

  try {
    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    expect(saveLabel(root)).toBe("Save file");
    expect(saveStatus(root)).toBe("Save cancelled. Nothing was written.");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a completed share says shared", async () => {
  const root = await renderRecoveryKeyReveal({ save: async () => ({ kind: "shared" }) });

  try {
    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    expect(saveLabel(root)).toBe("Shared");
    expect(saveStatus(root)).toBe("Recovery key shared.");
    expect(recoverySave(root).props["aria-label"]).toBe("Recovery key: Shared");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a native write failure carries its own reason", async () => {
  const root = await renderRecoveryKeyReveal({
    save: async () => ({ kind: "failed", reason: "The file couldn't be written." })
  });

  try {
    await act(async () => {
      recoverySave(root).props.onClick();
      await flush(0);
    });

    expect(saveLabel(root)).toBe("Couldn't save");
    expect(saveStatus(root)).toBe("The file couldn't be written.");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a new recovery key is not covered by the last save confirmation", async () => {
  const root = await renderRecoveryKeyReveal({ initialSave: { kind: "saved" } });

  try {
    // The card opens on the state a story shows, and a save has to reach it
    // through the platform, not through the prop.
    expect(saveLabel(root)).toBe("Saved");
    expect(saveStatus(root)).toBe("Recovery key saved to a file.");

    await act(async () => {
      root.update(
        <RecoveryKeyReveal
          recoveryKey={encodeRecoveryKey(fixedBytes(4))}
          envelopeSaved
          envelopeError={null}
          envelopeWarning={null}
          onRetryEnvelope={() => {}}
          onConfirm={() => {}}
          busy={false}
          initialSave={{ kind: "saved" }}
        />
      );
    });

    // The key on screen changed, so the old confirmation cannot speak for it.
    expect(saveLabel(root)).toBe("Save file");
    expect(saveStatus(root)).toBe("");
    expect(text(root)).not.toContain("Recovery key saved to a file.");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the reset confirmation takes focus, wraps Tab, closes on Escape, and returns focus", async () => {
  const values = await corruptAccountSecretStore();
  const focused: string[] = [];
  const active: { current: FakeNode | null } = { current: null };
  let cancel: FakeNode | null = null;
  let confirm: FakeNode | null = null;
  let panel: FakeNode | null = null;
  let triggers = 0;
  let restoredTrigger: FakeNode | null = null;

  const createNodeMock = (element: ReactElement): FakeNode | null => {
    const props = element.props as Record<string, unknown>;
    if (props.role === "alertdialog") {
      panel = fakeNode("panel", active, focused);
      panel.querySelectorAll = () =>
        [cancel, confirm].filter((node): node is FakeNode => node !== null);
      return panel;
    }
    if (element.type !== "button") return null;

    const label = elementText(props.children);
    if (label.includes("Keep record")) {
      cancel ??= fakeNode("keep-record", active, focused);
      return cancel;
    }
    if (label.includes("Start over") && String(props.className).includes("h-11")) {
      // The trigger unmounts while the confirmation is open, so returning
      // focus creates a second one. Counting them proves the return target.
      triggers += 1;
      const node = fakeNode(`trigger:${triggers}`, active, focused);
      if (triggers === 2) restoredTrigger = node;
      return node;
    }
    return null;
  };

  const root = await renderCorruptGate({ values, createNodeMock });

  await act(async () => {
    buttonContaining(root, "Start over")?.props.onClick();
  });
  await flush(20);

  const dialog = root.root.findByProps({ role: "alertdialog" });
  // The safe choice owns focus when the confirmation opens.
  expect(active.current).toBe(cancel!);

  // Tab wraps inside the confirmation instead of escaping to the gate.
  confirm = fakeNode("confirm", active, focused);
  const pressTab = (target: FakeNode, shiftKey = false): void => {
    act(() =>
      dialog.props.onKeyDown({
        key: "Tab",
        shiftKey,
        target,
        preventDefault: () => {},
        stopPropagation: () => {}
      })
    );
  };
  const restoreDocument = useFakeDocument(active);
  try {
    pressTab(cancel!);
    expect(active.current).toBe(confirm);
    // From the last control, Tab wraps to the first.
    pressTab(confirm);
    expect(active.current).toBe(cancel!);
    // From the first control, shift+Tab wraps to the last.
    pressTab(cancel!, true);
    expect(active.current).toBe(confirm);
  } finally {
    restoreDocument();
  }

  await act(async () => {
    dialog.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  await flush(20);

  expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
  expect(text(root)).toContain("Cottage can't unlock this device");
  expect(focused).toContain("trigger:2");
  expect(active.current).toBe(restoredTrigger);
  root.unmount();
});

test("admission completing after the shell rendered does not recreate the runtime", async () => {
  const secret = fixedBytes(58);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const admissionGate = deferred();
  const acquired: string[] = [];
  const released: string[] = [];
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => {
      await admissionGate.promise;
      return { status: "admitted", mode: "pass" };
    },
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts(
      { name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"],
      acquired,
      released
    )
  });

  // The database is open while the relay has not answered.
  expect(text(root)).toContain("Saved on this device");
  expect(acquired).toEqual([owner.id]);

  await act(async () => {
    admissionGate.resolve();
    await flush(20);
  });

  // Admission changes the sync state, not the database: one acquire, no release.
  expect(acquired).toEqual([owner.id]);
  expect(released).toEqual([]);
  expect(text(root)).not.toContain("Not syncing until this device is admitted");
  root.unmount();
});

test("a blocked admission keeps history readable and stays quiet in the composer", async () => {
  const secret = fixedBytes(59);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({
      status: "blocked",
      reason: "quota-taken",
      message: "The relay already holds this owner's quota for another workspace."
    }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  expect(text(root)).toContain("m1-composer");
  expect(screenText(root)).toContain("Saving paused");
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(0);
  expect(buttonContaining(root, "Retry")).toBeUndefined();
  root.unmount();
});

test("a linked device that is not admitted says so instead of showing an empty chat", async () => {
  const secret = fixedBytes(60);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(
    newLinkedAccountSecretRecord(secret, "user-a")
  );

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({
      status: "error",
      message: "The relay could not be reached."
    }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  expect(text(root)).toContain("m1-linked-not-admitted");
  expect(text(root)).toContain("This device is linked");
  expect(text(root)).toContain("can't download until it is approved");
  root.unmount();
});

test("a linked device blocked by replace-required is told to link again, never to replace", async () => {
  const secret = fixedBytes(80);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(
    newLinkedAccountSecretRecord(secret, "user-a")
  );

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmissions: async () => ({
      status: "blocked",
      reason: "replace-required",
      message:
        "This account already has a workspace on the relay. Replace its relay registration to continue."
    }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => screenText(root).includes("This account moved to another device"),
    "the linked-device moved banner"
  );
  const rendered = screenText(root);
  // A linked device may hold an older Account Secret; it must not replace the
  // newer workspace out from under the device that set it up.
  expect(rendered).toContain("not the current one");
  expect(rendered).toContain("Link this device again from a device you still control");
  expect(rendered).not.toContain("Sign in again with");
  expect(buttonContaining(root, "Use this device for your account")).toBeUndefined();
  expect(buttonContaining(root, "Retry")).toBeUndefined();

  // Signing in again reloads the same local Account Secret, so it cannot fix a
  // moved registration. The banner must carry the link flow itself.
  const relink = buttonContaining(root, "Link this device again");
  expect(relink).toBeDefined();
  await act(async () => {
    relink?.props.onClick();
    await Promise.resolve();
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-link-overlay" }).length).toBeGreaterThan(0);
  root.unmount();
});

test("the offline identity is cached when a workspace becomes ready", async () => {
  const secret = fixedBytes(61);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const writes: string[] = [];
  const clears: string[] = [];
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    offlineSession: {
      read: async () => null,
      write: async (record) => {
        writes.push(record.userId);
      },
      clear: async () => {
        clears.push("clear");
      }
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await flush(20);
  expect(writes).toEqual(["user-a"]);
  // The first sign-in must not clear the record it is about to write.
  expect(clears).toEqual([]);
  root.unmount();
});

test("a retryable admission retries by itself while the device stays online", async () => {
  const secret = fixedBytes(62);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  let checks = 0;
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => {
      checks += 1;
      return checks === 1
        ? { status: "retryable", reason: "network", message: "The relay could not be reached." }
        : { status: "admitted", mode: "pass" };
    },
    admissionRetryMs: 5,
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(() => checks >= 2, "the background admission retry");
  await flush(20);
  expect(checks).toBeGreaterThanOrEqual(2);
  expect(text(root)).not.toContain("Not syncing until this device is admitted");
  root.unmount();
});

test("a device_revoked certificate shows the removed screen and drops the relay", async () => {
  const secret = fixedBytes(52);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const seen: string[][] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async () => {
        throw new DeviceCertError("device_revoked", 403);
      }
    },
    acquireRuntime: async (_owner, wsUrls = []) => {
      seen.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => {}
      };
    }
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
    "the removed-device screen"
  );
  expect(seen.at(-1)).toEqual([]);
  root.unmount();
});

test("a device_limit certificate surfaces the way out to the devices screen", async () => {
  const secret = fixedBytes(56);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const seen: string[][] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async () => {
        throw new DeviceCertError("device-limit", 409);
      }
    },
    acquireRuntime: async (_owner, wsUrls = []) => {
      seen.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => {}
      };
    }
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-cert-notice" }).length > 0,
    "the device-limit notice"
  );
  const notice = screenText(root);
  expect(notice).toContain("This account has reached its device limit");
  expect(notice).toContain("Manage devices");
  // History is local; the refusal removes the transport, not the transcript.
  expect(seen.at(-1)).toEqual([]);
  root.unmount();
});

test("returning to the app while a certificate is withheld keeps the open chat and draft", async () => {
  const secret = fixedBytes(68);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const runtime = fakeRuntime({
    name: "fake",
    appOwner: owner
  } as unknown as M1EvoluRuntime["evolu"]);
  let mints = 0;
  const retryGate: { release: (() => void) | null } = { release: null };
  let acquired = 0;
  const globals = globalThis as { document?: unknown; HTMLElement?: unknown };
  const previousDocument = globals.document;
  const previousHTMLElement = globals.HTMLElement;
  const listeners = new Set<() => void>();
  let visibilityState = "visible";
  globals.HTMLElement = class {};
  globals.document = {
    get visibilityState() {
      return visibilityState;
    },
    get activeElement() {
      return null;
    },
    addEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") listeners.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") listeners.delete(listener);
    }
  };
  const setVisible = (state: "hidden" | "visible"): void => {
    visibilityState = state;
    if (state === "visible") for (const listener of [...listeners]) listener();
  };
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async () => {
        mints += 1;
        if (mints === 1) throw new DeviceCertError("device-limit", 409);
        // The return-from-picker retry is in flight while the shell is shown.
        await new Promise<void>((resolve) => {
          retryGate.release = resolve;
        });
        throw new DeviceCertError("device-limit", 409);
      }
    },
    acquireRuntime: async () => {
      acquired += 1;
      return { runtime, release: () => {} };
    }
  });

  try {
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-cert-notice" }).length > 0,
      "the device-limit notice"
    );
    expect(acquired).toBe(1);
    const draft = () => {
      const textarea = root.root
        .findAllByType("textarea")
        .find((node) => node.props["aria-label"] === "Message Cottage");
      expect(textarea).toBeDefined();
      return textarea as import("react-test-renderer").ReactTestInstance;
    };
    await act(async () => {
      draft().props.onChange({ target: { value: "unsent draft" } });
    });
    expect(draft().props.value).toBe("unsent draft");

    // The Android file picker hides the WebView and returning from it wakes
    // the document. The withheld transport retries, but local history is
    // already open: the shell must not be replaced by the history gate.
    await act(async () => {
      setVisible("hidden");
      setVisible("visible");
    });
    await flush(20);
    expect(mints).toBe(2);
    expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(1);
    expect(screenText(root)).not.toContain("Opening encrypted history");
    expect(draft().props.value).toBe("unsent draft");
    expect(acquired).toBe(1);

    retryGate.release?.();
    await flush(20);
    expect(draft().props.value).toBe("unsent draft");
    expect(acquired).toBe(1);
  } finally {
    root.unmount();
    await flush(20);
    if (previousDocument === undefined) delete globals.document;
    else globals.document = previousDocument;
    if (previousHTMLElement === undefined) delete globals.HTMLElement;
    else globals.HTMLElement = previousHTMLElement;
  }
});

test("an owner-not-registered certificate is named instead of a silent local-only app", async () => {
  const secret = fixedBytes(57);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async () => {
        throw new DeviceCertError("owner-not-registered", 403);
      }
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-cert-notice" }).length > 0,
    "the owner-not-registered notice"
  );
  expect(screenText(root)).toContain("This device isn't linked");
  expect(screenText(root)).toContain("Local threads stay readable here.");
  expect(screenText(root)).not.toContain("on the relay");
  expect(screenText(root)).not.toContain("device certificate");
  root.unmount();
});

test("a certificate minted before owner registration waits quietly and retries", async () => {
  const secret = fixedBytes(90);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const admissionGate = deferred();
  let ownerRegistered = false;
  let mints = 0;
  let cert = "";
  const acquired: string[][] = [];
  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => {
      await admissionGate.promise;
      ownerRegistered = true;
      return { status: "admitted", mode: "pass" };
    },
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async (request) => {
        mints += 1;
        if (!ownerRegistered) throw new DeviceCertError("owner-not-registered", 403);
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        return { cert, notAfter, enforced: true };
      }
    },
    acquireRuntime: async (_owner, wsUrls = []) => {
      acquired.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => {}
      };
    }
  });

  await pollUntil(() => mints >= 1, "the early certificate mint");
  // The owner admission has not registered on the relay yet. The 403 names a
  // registration race, not an unlinked install, so no warning belongs on screen.
  expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(0);
  expect(screenText(root)).not.toContain("This device isn't linked");

  await act(async () => {
    admissionGate.resolve();
    await flush(20);
  });

  // Once admission registers the owner, the held refusal heals without a reload.
  await pollUntil(
    () => mints >= 2 && acquired.some((urls) => urls[0] === `ws://127.0.0.1:4400/${cert}`),
    "the post-admission certificate"
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(0);
  root.unmount();
});

test("a failed refresh over a live certificate never announces a lost sync", async () => {
  const secret = fixedBytes(63);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  let mints = 0;
  let acquired = 0;
  const released: string[] = [];
  const synced = syncRuntime(
    { name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"],
    "fake",
    owner.id,
    ["open"]
  );

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async (request) => {
        mints += 1;
        if (mints > 1) throw new DeviceCertError("network");
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    acquireRuntime: async (appOwner) => {
      acquired += 1;
      return { runtime: synced.runtime, release: () => released.push(appOwner.id) };
    }
  });

  await pollUntil(() => acquired === 1, "the certified runtime");
  expect(mints).toBe(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(0);

  // The relay drops. A socket close cannot say whether it was a 401, so the app
  // asks for a new certificate; that mint fails while the first is still valid.
  await act(async () => {
    synced.set(["disconnected"]);
  });
  await pollUntil(() => mints >= 2, "the forced mint after the relay drop");
  await flush(50);
  expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(0);

  // A flapping relay inside the throttle window must not mint again, and a
  // failed refresh must not hand the shell a new transport array to reopen.
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await act(async () => {
      synced.set(["open"]);
    });
    await act(async () => {
      synced.set(["disconnected"]);
    });
    await flush(20);
  }
  expect(mints).toBe(2);
  expect(acquired).toBe(1);
  expect(released).toEqual([]);
  root.unmount();
});

test("a re-resolve that returns the same certificate does not reopen the runtime", async () => {
  const secret = fixedBytes(66);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  let mints = 0;
  let acquired = 0;
  const released: string[] = [];
  let cert: string | null = null;
  let notAfter = 0;
  const synced = syncRuntime(
    { name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"],
    "fake",
    owner.id,
    ["open"]
  );

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async (request) => {
        mints += 1;
        if (cert === null) {
          notAfter = Math.floor(Date.now() / 1000) + 86_400;
          cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        }
        // A successful re-resolve may hand back the very same certificate. The
        // shell must keep the transport array it already built from it, or it
        // disposes and reopens the database for nothing.
        return { cert, notAfter, enforced: true };
      }
    },
    acquireRuntime: async (appOwner) => {
      acquired += 1;
      return { runtime: synced.runtime, release: () => released.push(appOwner.id) };
    }
  });

  await pollUntil(() => acquired === 1, "the certified runtime");
  expect(mints).toBe(1);

  await act(async () => {
    synced.set(["disconnected"]);
  });
  await pollUntil(() => mints >= 2, "the forced mint after the relay drop");
  await flush(50);

  expect(mints).toBe(2);
  expect(acquired).toBe(1);
  expect(released).toEqual([]);
  expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(0);
  root.unmount();
});

test("the device cap opens the devices screen and clears after a retry", async () => {
  const secret = fixedBytes(64);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  let mints = 0;
  const seen: string[][] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async (request) => {
        mints += 1;
        // The first mint hits the cap; the second comes after a device was
        // removed on the devices screen.
        if (mints === 1) throw new DeviceCertError("device-limit", 409);
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    acquireRuntime: async (_owner, wsUrls = []) => {
      seen.push([...wsUrls]);
      return {
        runtime: fakeRuntime({
          name: "fake",
          appOwner: owner
        } as unknown as M1EvoluRuntime["evolu"]),
        release: () => {}
      };
    }
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-cert-notice" }).length === 1,
    "the device-limit notice"
  );
  expect(mints).toBe(1);

  // The way out of the cap is the in-app Devices destination; the notice opens
  // it without leaving the document.
  const manage = buttonContaining(root, "Manage devices");
  expect(manage).toBeDefined();
  await act(async () => {
    manage?.props.onClick();
  });
  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-hosts-page" }).length === 1,
    "the Devices destination"
  );
  expect(mints).toBe(1);

  // Still at the cap until a device is removed: the bar stays, and it carries
  // the retry for after that removal.
  expect(screenText(root)).toContain("This account has reached its device limit");
  const retry = buttonContaining(root, "Retry");
  expect(retry).toBeDefined();
  await act(async () => {
    retry?.props.onClick();
  });
  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-cert-notice" }).length === 0,
    "the notice to clear after a successful retry"
  );
  await pollUntil(
    () => seen.some((urls) => urls.length === 1 && urls[0]?.includes("/dc1.")),
    "the certified runtime"
  );
  root.unmount();
});

test("Review devices opens the in-app Devices destination", async () => {
  const secret = fixedBytes(66);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const localRecord = createDeviceKeyRecord(
    "user-a",
    secret,
    () => new Date("2026-01-02T09:00:00.000Z")
  );
  values.set(deviceKeyStorageKey("user-a"), localRecord);
  const linkedRecord = createDeviceKeyRecord(
    "user-a",
    secret,
    () => new Date("2026-11-29T09:00:00.000Z")
  );
  const linkedRow = {
    id: "linked-row",
    deviceId: linkedRecord.deviceId,
    publicKey: linkedRecord.publicKey,
    credential: linkedRecord.credential,
    signedAt: linkedRecord.createdAt,
    label: "Chrome on macOS",
    revokedAt: null,
    createdAt: linkedRecord.createdAt,
    updatedAt: null,
    isDeleted: null,
    ownerId: "owner"
  } as unknown as DeviceRow;
  await saveDeviceBaseline(values, {
    version: DEVICE_BASELINE_VERSION,
    userId: "user-a",
    initializedAt: "2026-01-01T00:00:00.000Z",
    deviceIds: [localRecord.deviceId]
  });

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    acquireRuntime: async (appOwner) => {
      const device = deviceEvolu(appOwner, [linkedRow]);
      return { runtime: fakeRuntime(device.evolu), release: () => {} };
    }
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-device-link-notice" }).length === 1,
    "the new-device notice"
  );
  const review = root.root.findByProps({ "data-testid": "m1-device-link-notice-review" });
  expect(visibleText(review)).toContain("Review devices");

  await act(async () => {
    review.props.onClick();
  });
  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-hosts-page" }).length === 1,
    "the Devices destination"
  );
  expect(screenText(root)).toContain("This device");
  root.unmount();
});

test("an owner refusal links again instead of signing in", async () => {
  const secret = fixedBytes(65);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    deviceCert: {
      mint: async () => {
        throw new DeviceCertError("owner-not-registered", 403);
      }
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-cert-notice" }).length > 0,
    "the owner-not-registered notice"
  );
  // Signing in again reloads the same local Account Secret and recreates the
  // same owner, so the refusal would repeat. A new device identity is the only
  // client-side recovery.
  expect(buttonContaining(root, "Retry")).toBeUndefined();
  expect(buttonContaining(root, "Sign in again")).toBeUndefined();
  const relink = buttonContaining(root, "Link again");
  expect(relink).toBeDefined();
  await act(async () => {
    relink?.props.onClick();
    await Promise.resolve();
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-link-overlay" }).length).toBeGreaterThan(0);
  root.unmount();
});

test("the status route shows the removed screen and is signed by the device key", async () => {
  const secret = fixedBytes(53);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const polled: { request: DeviceStatusRequest | null } = { request: null };

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async (request) => {
      polled.request = request;
      return {
        kind: "ok",
        revoked: true,
        revokedAt: "2026-11-30T10:02:00.000Z",
        serverTime: 1767225600
      };
    }
  };

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    devices,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
    "the status poll to report revocation"
  );
  expect(polled.request).not.toBeNull();
  expect(polled.request?.ownerId).toBe(owner.id);
  expect(polled.request?.deviceId).toHaveLength(43);
  expect(polled.request?.timestamp).toBeGreaterThan(0);
  expect(polled.request?.signature.length).toBeGreaterThan(0);
  root.unmount();
});

/**
 * A native realm: the shell marker makes `isNativeWebview` true. Restore it in
 * `finally` so the next test sees the web realm again.
 */
function enterNativeRealm(): () => void {
  const scope = globalThis as Record<string, unknown>;
  const previous = scope["__TAURI_INTERNALS__"];
  scope["__TAURI_INTERNALS__"] = {};
  return () => {
    if (previous === undefined) delete scope["__TAURI_INTERNALS__"];
    else scope["__TAURI_INTERNALS__"] = previous;
  };
}

/** A signed-in device whose certificate mints, so the status poll can run. */
function statusPollApp(
  owner: ReturnType<typeof createM1Owner>,
  values: AccountSecretKeyValueStore,
  ports: { readonly deviceStatus?: DeviceStatusPort; readonly devices?: DevicesPort }
): M1AppPorts {
  return {
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    ...(ports.deviceStatus === undefined ? {} : { deviceStatus: ports.deviceStatus }),
    ...(ports.devices === undefined ? {} : { devices: ports.devices }),
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  };
}

/** A web devices port that never reports a removal. */
function quietDevicesPort(onStatus: () => void): DevicesPort {
  return {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => {
      onStatus();
      return { kind: "ok", revoked: false, revokedAt: null };
    }
  };
}

test("a native status port shows the removed screen without a generic sync error", async () => {
  const secret = fixedBytes(55);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const polled: NativeDeviceStatusRequest[] = [];
  const serverTime = Math.floor(Date.now() / 1000) + 120;

  // The native adapter surfaces `400 clock_skew` as a typed error rather than a
  // result kind; the contract's one corrected retry must still happen.
  const deviceStatus: DeviceStatusPort = {
    status: async (request) => {
      polled.push(request);
      if (polled.length === 1) throw new DeviceCertError("clock-skew", 400, serverTime);
      return { revoked: true, revokedAt: "2026-11-30T10:02:00.000Z" };
    }
  };
  // A web port is also supplied: the realm, not the port, decides. Asking the
  // cookie route here would be the shadowing bug this test guards.
  let webStatusCalls = 0;

  const restoreNative = enterNativeRealm();
  let root: ReactTestRenderer | null = null;
  try {
    root = await renderM1App(
      statusPollApp(owner, values, {
        deviceStatus,
        devices: quietDevicesPort(() => webStatusCalls++)
      })
    );

    await pollUntil(
      () => root!.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the native status poll to show the removed screen"
    );

    // A closed relay socket used to reach the user as a generic sync failure.
    const visible = text(root);
    expect(visible).toContain("This device was removed");
    expect(visible).not.toContain("Can't reach sync");

    // Exactly one corrected retry, with the server's clock.
    expect(polled.length).toBe(2);
    expect(polled[0]?.timestamp).not.toBe(serverTime);
    expect(polled[1]?.timestamp).toBe(serverTime);
    expect(webStatusCalls).toBe(0);

    // The webview built the body and the signature; the shell only forwards it.
    const request = polled[1]!;
    expect(request.ownerId).toBe(owner.id);
    expect(request.deviceId).toHaveLength(43);
    const uint32 = (value: number): Uint8Array => {
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setUint32(0, value, false);
      return bytes;
    };
    const field = (value: string): Uint8Array => {
      const bytes = new TextEncoder().encode(value);
      return concatBytes(uint32(bytes.length), bytes);
    };
    const transcript = concatBytes(
      new TextEncoder().encode("device-status/v1"),
      Uint8Array.of(0),
      field(request.ownerId),
      field(request.deviceId),
      uint32(request.timestamp)
    );
    expect(
      ed25519.verify(
        base64UrlDecode(request.signature, 64),
        transcript,
        base64UrlDecode(request.deviceId)
      )
    ).toBe(true);
  } finally {
    root?.unmount();
    restoreNative();
  }
});

test("a native clock-skew retry is bounded to one and yields no verdict", async () => {
  const secret = fixedBytes(56);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const polled: NativeDeviceStatusRequest[] = [];
  const serverTime = Math.floor(Date.now() / 1000) + 120;

  // Both calls skew: a loop would keep retrying, the contract allows one.
  const deviceStatus: DeviceStatusPort = {
    status: async (request) => {
      polled.push(request);
      throw new DeviceCertError("clock-skew", 400, serverTime);
    }
  };

  const restoreNative = enterNativeRealm();
  let root: ReactTestRenderer | null = null;
  try {
    root = await renderM1App(statusPollApp(owner, values, { deviceStatus }));
    await pollUntil(() => polled.length >= 2, "the corrected retry");
    await flush(40);

    expect(polled.length).toBe(2);
    expect(polled[1]?.timestamp).toBe(serverTime);
    // No third call and no verdict: the screen stays usable, not removed.
    expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" })).toHaveLength(0);
  } finally {
    root?.unmount();
    restoreNative();
  }
});

test("a device_revoked refusal from the native status route shows the removed screen", async () => {
  const secret = fixedBytes(57);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  let calls = 0;

  const deviceStatus: DeviceStatusPort = {
    status: async () => {
      calls += 1;
      throw new DeviceCertError("device_revoked", 403);
    }
  };

  const restoreNative = enterNativeRealm();
  let root: ReactTestRenderer | null = null;
  try {
    root = await renderM1App(statusPollApp(owner, values, { deviceStatus }));
    await pollUntil(
      () => root!.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the native refusal to show the removed screen"
    );

    expect(calls).toBe(1);
    expect(text(root)).toContain("This device was removed");
  } finally {
    root?.unmount();
    restoreNative();
  }
});

test("both status ports supplied: the web realm still uses the devices port", async () => {
  const secret = fixedBytes(58);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  let webStatusCalls = 0;
  let nativeStatusCalls = 0;

  const devices: DevicesPort = quietDevicesPort(() => {
    webStatusCalls += 1;
  });
  const deviceStatus: DeviceStatusPort = {
    status: async () => {
      nativeStatusCalls += 1;
      throw new DeviceCertError("device_revoked", 403);
    }
  };

  const root = await renderM1App(statusPollApp(owner, values, { deviceStatus, devices }));
  try {
    await pollUntil(() => webStatusCalls >= 1, "the web status poll");
    await flush(20);

    expect(webStatusCalls).toBeGreaterThanOrEqual(1);
    expect(nativeStatusCalls).toBe(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" })).toHaveLength(0);
  } finally {
    root.unmount();
  }
});

test("the status route is polled while the certificate is withheld", async () => {
  const secret = fixedBytes(59);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  // The device key predates the refusal. The status route is signed with it,
  // so a certificate that cannot mint must not stop the poll that needs it.
  await values.set(
    deviceKeyStorageKey("user-a"),
    createDeviceKeyRecord("user-a", secret, () => new Date("2026-11-01T08:00:00.000Z"))
  );
  let statusCalls = 0;

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => {
      statusCalls += 1;
      return {
        kind: "ok",
        revoked: true,
        revokedAt: "2026-11-30T10:02:00.000Z"
      };
    }
  };

  const root = await renderM1App({
    ...statusPollApp(owner, values, { devices }),
    deviceCert: {
      mint: async () => {
        throw new DeviceCertError("owner-not-registered", 403);
      }
    }
  });

  try {
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the status route to report removal while the certificate is withheld"
    );
    // The gate restored in #161: an `error` certificate still polls. Reverting
    // it to ready/refreshing-only leaves the route uncalled and the screen
    // absent, so the assertion below is what fails.
    expect(statusCalls).toBeGreaterThanOrEqual(1);
  } finally {
    root.unmount();
  }
});

test("linking a removed device again replaces only the identity and keeps local history", async () => {
  const secret = fixedBytes(54);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const oldKey = createDeviceKeyRecord(
    "user-a",
    secret,
    () => new Date("2026-11-01T08:00:00.000Z")
  );
  await values.set(deviceKeyStorageKey("user-a"), oldKey);
  await values.set(`deviceCert:user-a`, { cert: "dc1.cached.cached", notAfter: 1, kid: "k" });

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({ kind: "ok", revoked: true, revokedAt: null })
  };
  let deletedDatabases = 0;
  const disposed: string[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    devices,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    disposeRuntime: async (target) => {
      disposed.push(typeof target === "string" ? target : target.id);
    },
    deleteEvoluDatabase: async () => {
      deletedDatabases += 1;
      return { ok: true };
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
    "the removed-device screen"
  );

  await act(async () => {
    buttonContaining(root, "Link this device again")?.props.onClick();
  });
  await flush();
  await act(async () => {
    buttonContaining(root, "Link again")?.props.onClick();
  });
  await flush(30);

  expect(await values.get(deviceKeyStorageKey("user-a"))).toBeUndefined();
  expect(await values.get("deviceCert:user-a")).toBeUndefined();
  // Relink is identity-only: the Account Secret and the Evolu database stay, so
  // abandoning the link leaves local history readable.
  expect(await values.get("accountSecret:user-a")).toBeDefined();
  expect(deletedDatabases).toBe(0);
  expect(disposed).toEqual([owner.id]);
  expect(root.root.findAllByProps({ "data-testid": "m1-link-overlay" }).length).toBeGreaterThan(0);

  // Cancelling the link returns to the removed-device view, not onboarding, so
  // the retained secret and local database stay reachable.
  await act(async () => {
    const linkScreen = root.root.findByProps({ "data-testid": "m1-link-device" });
    linkScreen
      .findAllByType("button")
      .find((node) => visibleText(node).includes("Cancel"))
      ?.props.onClick();
  });
  await flush(20);
  expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length).toBeGreaterThan(
    0
  );
  expect(await values.get("accountSecret:user-a")).toBeDefined();

  // The next link has nothing to reuse, so it mints a different device id.
  const nextKey = await loadOrCreateDeviceKey({
    userId: "user-a",
    accountSecret: secret,
    store: values
  });
  expect(nextKey.deviceId).not.toBe(oldKey.deviceId);
  root.unmount();
});

test("completing a relink from the removed view clears the removed screen and acquires the runtime", async () => {
  const approvingValues = createMemoryAccountSecretKeyValueStore();
  const newValues = createMemoryAccountSecretKeyValueStore();
  const secret = fixedBytes(63);
  await createAccountSecretStore(approvingValues, "user-a").save(recordFor("user-a", secret));
  await createAccountSecretStore(newValues, "user-a").save(recordFor("user-a", secret));
  await newValues.set(
    deviceKeyStorageKey("user-a"),
    createDeviceKeyRecord("user-a", secret, () => new Date("2026-11-01T08:00:00.000Z"))
  );
  await newValues.set(`deviceCert:user-a`, { cert: "dc1.cached.cached", notAfter: 1, kid: "k" });

  const relay = new LinkRelayHarness();
  const approver = await renderReadyDevice({
    userId: "user-a",
    values: approvingValues,
    secret,
    linkClient: relay
  });
  let rootNew: Awaited<ReturnType<typeof renderM1App>> | null = null;

  try {
    // Open the approving device first: two M1App roots share the global
    // Add-a-device opener, and the removed root unregisters it when it settles.
    await openHosts(approver.root);
    const addDevice = await waitFor(
      () => buttonContaining(approver.root, "Link a device"),
      "the Link a device action"
    );
    await act(async () => {
      addDevice.props.onClick({ currentTarget: null });
    });
    await flush(10);

    let revoked = true;
    const devices: DevicesPort = {
      list: async () => ({ kind: "ok", devices: [] }),
      remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
      status: async () => ({ kind: "ok", revoked, revokedAt: null })
    };
    const acquiredNew: string[] = [];
    const newDevice = deviceEvolu(createM1Owner(secret));
    rootNew = await renderM1App({
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: fixtureStream,
      digestStorage: null,
      createAccountSecretKeyValueStore: () => newValues,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayWsUrls: ["ws://127.0.0.1:4400/"],
      relayReady: () => true,
      relayConfigError: null,
      devices,
      deviceCert: {
        mint: async (request) => {
          const notAfter = Math.floor(Date.now() / 1000) + 86_400;
          return {
            cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
            notAfter,
            enforced: true
          };
        }
      },
      createLinkClient: () => relay,
      linkScanCapable: false,
      ...runtimePorts(newDevice.evolu, acquiredNew)
    });

    await pollUntil(
      () => rootNew!.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the removed-device screen"
    );
    revoked = false;

    await act(async () => {
      rootNew!.root.findByProps({ "data-testid": "m1-removed-relink" }).props.onClick();
    });
    await flush();
    await act(async () => {
      rootNew!.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
    });
    await flush(20);
    await act(async () => {
      buttonContaining(rootNew!, "Show QR code")?.props.onClick();
    });
    await pollUntil(() => relay.code !== null, "the relink session");

    await enterLinkCode(approver.root, relay.code!);
    expect(rootNew!.root.findAllByProps({ "data-testid": "m1-link-words" })).toHaveLength(1);
    await act(async () => {
      buttonContaining(approver.root, "They match")?.props.onClick();
    });
    await flush(30);
    expect(relay.secrets).toBe(1);
    const keep = await waitFor(
      () => buttonContaining(rootNew!, "They match"),
      "the relinked device keep button"
    );
    await act(async () => {
      keep.props.onClick();
    });
    await flush(150);

    expect(rootNew.root.findAllByProps({ "data-testid": "m1-removed-device" })).toHaveLength(0);
    expect(acquiredNew).toContain(createM1Owner(secret).id);
    expect(await newValues.get("accountSecret:user-a")).toBeDefined();
  } finally {
    approver.root.unmount();
    rootNew?.unmount();
  }
});

test("cancelling a relink waits for the identity clear before restoring the removed view", async () => {
  const secret = fixedBytes(64);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  await values.set(
    deviceKeyStorageKey("user-a"),
    createDeviceKeyRecord("user-a", secret, () => new Date("2026-11-01T08:00:00.000Z"))
  );
  await values.set(`deviceCert:user-a`, { cert: "dc1.cached.cached", notAfter: 1, kid: "k" });

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({ kind: "ok", revoked: true, revokedAt: null })
  };
  let releaseDispose: (() => void) | null = null;
  const disposeHeld = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  const disposed: string[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    devices,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    disposeRuntime: async (target) => {
      disposed.push(typeof target === "string" ? target : target.id);
      await disposeHeld;
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  try {
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the removed-device screen"
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-removed-relink" }).props.onClick();
    });
    await flush();
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
    });
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-link-device" }).length > 0,
      "the link screen"
    );

    await act(async () => {
      const linkScreen = root.root.findByProps({ "data-testid": "m1-link-device" });
      linkScreen
        .findAllByType("button")
        .find((node) => visibleText(node).includes("Cancel"))
        ?.props.onClick();
    });
    await flush(20);
    expect(disposed).toEqual([owner.id]);
    // Cancel is waiting on the clear; the removed view must not come back yet.
    expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" })).toHaveLength(0);

    const release = releaseDispose as (() => void) | null;
    release?.();
    await flush(30);
    expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length).toBeGreaterThan(
      0
    );
    expect(await values.get("accountSecret:user-a")).toBeDefined();
  } finally {
    root.unmount();
  }
});

test("deleting local data clears the identity, disposes the runtime, and deletes the Evolu database once", async () => {
  const secret = fixedBytes(58);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  await values.set(
    deviceKeyStorageKey("user-a"),
    createDeviceKeyRecord("user-a", secret, () => new Date("2026-11-01T08:00:00.000Z"))
  );
  await values.set(`deviceCert:user-a`, { cert: "dc1.cached.cached", notAfter: 1, kid: "k" });

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({ kind: "ok", revoked: true, revokedAt: null })
  };
  const disposed: string[] = [];
  const deleted: string[] = [];
  const order: string[] = [];

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    devices,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    disposeRuntime: async (target) => {
      const id = typeof target === "string" ? target : target.id;
      disposed.push(id);
      order.push(`dispose:${id}`);
    },
    deleteEvoluDatabase: async (target) => {
      deleted.push(target.id);
      order.push(`delete:${target.id}`);
      return { ok: true };
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
    "the removed-device screen"
  );
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-delete" }).props.onClick();
  });
  await flush();
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
  });
  await flush(30);

  // The live instance deletes its own database (Evolu's coordinated pool lock)
  // before the runtime is disposed.
  expect(deleted).toEqual([owner.id]);
  expect(disposed).toEqual([owner.id]);
  expect(order).toEqual([`delete:${owner.id}`, `dispose:${owner.id}`]);
  expect(await values.get("accountSecret:user-a")).toBeUndefined();
  expect(await values.get(deviceKeyStorageKey("user-a"))).toBeUndefined();
  expect(await values.get("deviceCert:user-a")).toBeUndefined();
  expect(screenText(root)).toContain("Start using Cottage");
  root.unmount();
});

test("a failed database deletion reports the existing local-delete error and keeps the reset", async () => {
  const secret = fixedBytes(59);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({ kind: "ok", revoked: true, revokedAt: null })
  };
  let deleteCalls = 0;
  let disposeCalls = 0;

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    devices,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    disposeRuntime: async () => {
      disposeCalls += 1;
    },
    deleteEvoluDatabase: async () => {
      deleteCalls += 1;
      return { ok: false, message: "database held by another tab" };
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
    "the removed-device screen"
  );
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-delete" }).props.onClick();
  });
  await flush();
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
  });
  await flush(30);

  expect(deleteCalls).toBe(1);
  expect(disposeCalls).toBe(0);
  // The identity is retained when the database cannot be deleted, and the
  // removed-device view stays mounted so the same action can be retried.
  expect(await values.get("accountSecret:user-a")).toBeDefined();
  expect(screenText(root)).toContain("The local device data could not be deleted.");
  expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length).toBeGreaterThan(
    0
  );
  expect(root.root.findByProps({ "data-testid": "m1-removed-confirm-button" })).toBeDefined();
  root.unmount();
});

test("a held local delete names the other tab and a retry succeeds", async () => {
  const secret = fixedBytes(62);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({ kind: "ok", revoked: true, revokedAt: null })
  };
  let deleteCalls = 0;

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    devices,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    deleteEvoluDatabase: async () => {
      deleteCalls += 1;
      return deleteCalls === 1
        ? { ok: false, reason: "held", message: "held by another tab" }
        : { ok: true };
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
    "the removed-device screen"
  );
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-delete" }).props.onClick();
  });
  await flush();
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
  });
  await flush(30);

  expect(deleteCalls).toBe(1);
  expect(screenText(root)).toContain("Another tab has this account open");
  expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length).toBeGreaterThan(
    0
  );

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
  });
  await flush(30);

  expect(deleteCalls).toBe(2);
  expect(await values.get("accountSecret:user-a")).toBeUndefined();
  expect(screenText(root)).toContain("Start using Cottage");
  root.unmount();
});

test("a local delete aborts when another tab replaced the account record", async () => {
  const secret = fixedBytes(60);
  const replacement = fixedBytes(61);
  const owner = createM1Owner(secret);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({ kind: "ok", revoked: true, revokedAt: null })
  };
  let deleteCalls = 0;

  const root = await renderM1App({
    auth: accountAuth("user-a", {}),
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayWsUrls: ["ws://127.0.0.1:4400/"],
    relayReady: () => true,
    relayConfigError: null,
    devices,
    deviceCert: {
      mint: async (request) => {
        const notAfter = Math.floor(Date.now() / 1000) + 86_400;
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    },
    deleteEvoluDatabase: async () => {
      deleteCalls += 1;
      return { ok: true };
    },
    ...runtimePorts({ name: "fake", appOwner: owner } as unknown as M1EvoluRuntime["evolu"], [])
  });

  await pollUntil(
    () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
    "the removed-device screen"
  );
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-delete" }).props.onClick();
  });
  await flush();

  // Another tab saves a different owner before this tab confirms.
  await values.set(accountSecretKey("user-a"), recordFor("user-a", replacement));
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
  });
  await flush(30);

  expect(deleteCalls).toBe(0);
  expect(await values.get("accountSecret:user-a")).toBeDefined();
  expect(screenText(root)).toContain("This account changed in another tab");
  expect(root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length).toBeGreaterThan(
    0
  );
  root.unmount();
});

function accountAuthWithControl(
  initial: string | null,
  emails: Record<string, string> = {}
): { readonly auth: AuthPort; readonly minted: string[] } {
  const base = accountAuth(initial, emails);
  const minted: string[] = [];
  const auth: AuthPort = {
    ...base,
    mintControlToken: async () => {
      const token = `control-jwt-${minted.length + 1}.payload.signature`;
      minted.push(token);
      return token;
    }
  };
  return { auth, minted };
}

function memoryControlIdentityStore(): ControlIdentityValueStore {
  const values = new Map<string, unknown>();
  return {
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => {
      values.set(key, value);
    }
  };
}

interface FakeControlPort extends ControlPort {
  readonly disconnectCount: number;
}

function createFakeControlPort(): FakeControlPort {
  let connected = false;
  let disconnects = 0;
  const status = () => ({
    configured: true,
    connected,
    userId: null,
    deviceId: null,
    ownPublicKey: "A".repeat(43),
    online: []
  });
  return {
    configure: async () => {
      connected = false;
      return status();
    },
    updateToken: async () => {},
    identity: async () => ({ publicKey: "A".repeat(43) }),
    setPeerKeys: async () => {},
    connect: async () => {
      connected = true;
      return status();
    },
    disconnect: async () => {
      disconnects += 1;
      connected = false;
      return status();
    },
    status: async () => status(),
    request: async () => ({}),
    subscribePresence: () => () => {},
    subscribeStatus: () => () => {},
    subscribeEvents: () => () => {},
    get disconnectCount() {
      return disconnects;
    }
  };
}

function readChatControl(root: ReactTestRenderer): M1ChatControl | null {
  const chat = root.root.findAllByType(M1Chat)[0];
  if (chat === undefined) return null;
  return (chat.props as { readonly control?: M1ChatControl | null }).control ?? null;
}

async function renderControlApp(options: {
  readonly auth: AuthPort;
  readonly values: AccountSecretKeyValueStore;
  readonly secret?: Uint8Array;
  readonly extra?: Partial<M1AppPorts>;
}): Promise<{
  readonly root: ReactTestRenderer;
  readonly ports: M1AppPorts;
  readonly acquired: string[];
  readonly released: string[];
}> {
  const acquired: string[] = [];
  const released: string[] = [];
  const fixedDevice =
    options.secret === undefined ? null : deviceEvolu(createM1Owner(options.secret));
  const ports: M1AppPorts = {
    auth: options.auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    digestStorage: null,
    createAccountSecretKeyValueStore: () => options.values,
    envelopeClient: memoryEnvelopeClient(),
    checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
    relayReady: () => true,
    relayWsUrl: "ws://127.0.0.1:4400/",
    relayConfigError: null,
    acquireRuntime: async (appOwner) => {
      acquired.push(appOwner.id);
      const device = fixedDevice ?? deviceEvolu(appOwner);
      return { runtime: fakeRuntime(device.evolu), release: () => released.push(appOwner.id) };
    },
    ...options.extra
  };
  const root = await renderM1App(ports);
  return { root, ports, acquired, released };
}

test("production web wiring supplies a stable control port and resolves fresh control tokens", async () => {
  const secret = fixedBytes(201);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const { auth, minted } = accountAuthWithControl("user-a");
  const identityStore = memoryControlIdentityStore();
  const created: Array<{ options: WebControlPortOptions; port: FakeControlPort }> = [];

  const app = await renderControlApp({
    auth,
    values,
    secret,
    extra: {
      controlIdentityStore: identityStore,
      createWebControlPort: (options) => {
        const port = createFakeControlPort();
        created.push({ options, port });
        return port;
      }
    }
  });

  try {
    await pollUntil(() => readChatControl(app.root) !== null, "the web control prop");
    const control = readChatControl(app.root)!;
    expect(created).toHaveLength(1);
    expect(control.isWeb).toBe(true);
    expect(control.userId).toBe("user-a");
    expect(control.localDeviceId.length).toBeGreaterThan(0);
    expect(control.port).toBe(created[0]!.port);
    const expectedRelay = new URL("/control/v1", APP_ORIGIN);
    expectedRelay.protocol = expectedRelay.protocol === "https:" ? "wss:" : "ws:";
    expect(control.relayUrl).toBe(expectedRelay.toString());
    expect(created[0]!.options.userId).toBe("user-a");
    expect(created[0]!.options.deviceId).toBe(control.localDeviceId);
    expect(created[0]!.options.relayUrl).toBe(control.relayUrl);
    expect(created[0]!.options.token).toBe(control.token);
    expect(created[0]!.options.valueStore).toBe(identityStore);
    expect(control.evolu).toBeDefined();

    const provider = control.token;
    expect(typeof provider).toBe("function");
    if (typeof provider !== "function") throw new Error("the token source must be lazy");
    const before = minted.length;
    const first = await provider();
    const second = await provider();
    expect(minted).toHaveLength(before + 2);
    expect(first).not.toBe(second);
    expect(minted).toContain(first);
    expect(minted).toContain(second);

    const firstPort = control.port;
    await act(async () => {
      app.root.update(<M1App ports={app.ports} />);
    });
    await flush(20);
    expect(readChatControl(app.root)?.port).toBe(firstPort);
    expect(created).toHaveLength(1);
    expect(created[0]!.port.disconnectCount).toBe(0);
  } finally {
    app.root.unmount();
  }
  await flush(10);
  expect(created[0]!.port.disconnectCount).toBeGreaterThan(0);
});

test("production wiring leaves control off without a control token, a session, or a relay", async () => {
  const secret = fixedBytes(202);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));

  const noTokenFactory = { calls: 0 };
  const noToken = await renderControlApp({
    auth: accountAuth("user-a", {}),
    values,
    secret,
    extra: {
      controlIdentityStore: memoryControlIdentityStore(),
      createWebControlPort: () => {
        noTokenFactory.calls += 1;
        return createFakeControlPort();
      }
    }
  });
  try {
    await pollUntil(
      () => noToken.root.root.findAllByType(M1Chat).length > 0,
      "the chat shell without a control token"
    );
    await flush(30);
    expect(readChatControl(noToken.root)).toBeNull();
    expect(noTokenFactory.calls).toBe(0);
  } finally {
    noToken.root.unmount();
  }

  const signedOutFactory = { calls: 0 };
  const signedOut = await renderControlApp({
    auth: accountAuth(null, {}),
    values,
    extra: {
      controlIdentityStore: memoryControlIdentityStore(),
      createWebControlPort: () => {
        signedOutFactory.calls += 1;
        return createFakeControlPort();
      }
    }
  });
  try {
    await flush(40);
    expect(readChatControl(signedOut.root)).toBeNull();
    expect(signedOutFactory.calls).toBe(0);
  } finally {
    signedOut.root.unmount();
  }

  const { auth } = accountAuthWithControl("user-a");
  const disabledFactory = { calls: 0 };
  const disabled = await renderControlApp({
    auth,
    values,
    secret,
    extra: {
      controlRelayUrl: null,
      controlIdentityStore: memoryControlIdentityStore(),
      createWebControlPort: () => {
        disabledFactory.calls += 1;
        return createFakeControlPort();
      }
    }
  });
  try {
    await pollUntil(
      () => disabled.root.root.findAllByType(M1Chat).length > 0,
      "the chat shell with relay disabled"
    );
    await flush(30);
    expect(readChatControl(disabled.root)).toBeNull();
    expect(disabledFactory.calls).toBe(0);
  } finally {
    disabled.root.unmount();
  }

  const invalidFactory = { calls: 0 };
  const invalid = await renderControlApp({
    auth,
    values,
    secret,
    extra: {
      controlRelayUrl: "ws://relay.example.test/control/v1",
      controlIdentityStore: memoryControlIdentityStore(),
      createWebControlPort: () => {
        invalidFactory.calls += 1;
        return createFakeControlPort();
      }
    }
  });
  try {
    await pollUntil(
      () => invalid.root.root.findAllByType(M1Chat).length > 0,
      "the chat shell with an invalid relay URL"
    );
    await flush(30);
    expect(readChatControl(invalid.root)).toBeNull();
    expect(invalidFactory.calls).toBe(0);
  } finally {
    invalid.root.unmount();
  }
});

test("a revoked device removes production control even when a control token exists", async () => {
  const secret = fixedBytes(203);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
  const { auth } = accountAuthWithControl("user-a");
  const devices: DevicesPort = {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({
      kind: "ok",
      revoked: true,
      revokedAt: "2026-11-30T10:02:00.000Z",
      serverTime: 1767225600
    })
  };
  const created: FakeControlPort[] = [];
  const app = await renderControlApp({
    auth,
    values,
    secret,
    extra: {
      devices,
      controlIdentityStore: memoryControlIdentityStore(),
      createWebControlPort: () => {
        const port = createFakeControlPort();
        created.push(port);
        return port;
      },
      deviceCert: {
        mint: async (request) => {
          const notAfter = Math.floor(Date.now() / 1000) + 86_400;
          return {
            cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
            notAfter,
            enforced: true
          };
        }
      }
    }
  });
  try {
    await pollUntil(
      () => app.root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the removed-device screen"
    );
    expect(readChatControl(app.root)).toBeNull();
    for (const port of created) expect(port.disconnectCount).toBeGreaterThan(0);
  } finally {
    app.root.unmount();
  }
});

test("native production wiring uses the Tauri control bridge and native port", async () => {
  const restore = enterNativeRealm();
  let root: ReactTestRenderer | null = null;
  try {
    const secret = fixedBytes(204);
    const values = createMemoryAccountSecretKeyValueStore();
    await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
    const { auth, minted } = accountAuthWithControl("user-a");
    const calls: Array<{ readonly command: string; readonly args: Record<string, unknown> }> = [];
    let connected = false;
    let unlistened = 0;
    const status = () => ({
      configured: true,
      connected,
      userId: "user-a",
      deviceId: "native-device",
      ownPublicKey: "A".repeat(43),
      online: []
    });
    const bridge: Partial<NativeControlBridge> = {
      invoke: async (command, args) => {
        calls.push({ command, args });
        if (command === "control_configure") {
          connected = false;
          return status();
        }
        if (command === "control_connect") {
          connected = true;
          return status();
        }
        if (command === "control_disconnect") {
          connected = false;
          return status();
        }
        if (command === "control_identity") return { publicKey: "A".repeat(43) };
        if (command === "control_status") return status();
        if (command === "control_request") return {};
        return null;
      },
      listen: async () => async () => {
        unlistened += 1;
      }
    };
    let webFactoryCalls = 0;
    const app = await renderControlApp({
      auth,
      values,
      secret,
      extra: {
        nativeControlBridge: bridge,
        createWebControlPort: () => {
          webFactoryCalls += 1;
          return createFakeControlPort();
        }
      }
    });
    root = app.root;
    await pollUntil(() => readChatControl(root!) !== null, "the native control prop");
    const control = readChatControl(root)!;
    expect(control.isWeb).toBe(false);
    expect(webFactoryCalls).toBe(0);
    await pollUntil(
      () => calls.some((call) => call.command === "control_connect"),
      "native control connection setup"
    );
    const configure = calls.find((call) => call.command === "control_configure");
    expect(configure).toBeDefined();
    const input = configure!.args["input"] as Record<string, unknown>;
    expect(input["userId"]).toBe("user-a");
    expect(input["deviceId"]).toBe(control.localDeviceId);
    expect(input["relayUrl"]).toBe(control.relayUrl);
    expect(input["proxyUrl"]).toBe("http://localhost:8080/");
    expect(typeof input["token"]).toBe("string");
    expect(minted).toContain(input["token"] as string);
    expect(calls.some((call) => call.command === "control_status")).toBe(true);

    await act(async () => {
      root?.unmount();
    });
    root = null;
    expect(calls.some((call) => call.command === "control_disconnect")).toBe(true);
    expect(unlistened).toBe(3);
  } finally {
    if (root !== null) root.unmount();
    restore();
  }
});

test("the desktop folder picker approves only through the host picker command", async () => {
  const calls: Array<{ readonly command: string; readonly args: Record<string, unknown> }> = [];
  const picker = createWorkspaceFolderPicker(async (command, args) => {
    calls.push({ command, args });
    return "/Projects/Pilot";
  });

  expect(await picker.pick()).toBe("/Projects/Pilot");
  expect(calls).toEqual([{ command: WORKSPACE_FOLDER_PICKER_COMMAND, args: {} }]);
  expect(WORKSPACE_FOLDER_PICKER_COMMAND).toBe("agent_pick_workspace_root");
  expect(calls.some((call) => call.command === "agent_approve_workspace_root")).toBe(false);

  for (const reply of [null, undefined, "", "   ", false, ["/Projects/Pilot"]]) {
    expect(parseWorkspaceFolderChoice(reply)).toBeNull();
  }
});

test("production web control port is rebuilt when the signed-in account changes", async () => {
  const secretA = fixedBytes(211);
  const secretB = fixedBytes(212);
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secretA));
  await createAccountSecretStore(values, "user-b").save(recordFor("user-b", secretB));
  const { auth } = accountAuthWithControl("user-a", { "b@example.test": "user-b" });
  const created: Array<{ options: WebControlPortOptions; port: FakeControlPort }> = [];
  const app = await renderControlApp({
    auth,
    values,
    extra: {
      controlIdentityStore: memoryControlIdentityStore(),
      createWebControlPort: (options) => {
        const port = createFakeControlPort();
        created.push({ options, port });
        return port;
      }
    }
  });
  try {
    await pollUntil(() => readChatControl(app.root)?.userId === "user-a", "user-a control");
    const firstPort = readChatControl(app.root)!.port;
    expect(created[0]!.options.userId).toBe("user-a");

    await signOut(app.root);
    await flush(20);
    await signIn(app.root, "b@example.test");
    await flush(40);
    await pollUntil(() => readChatControl(app.root)?.userId === "user-b", "user-b control");
    const second = readChatControl(app.root)!;
    expect(second.port).not.toBe(firstPort);
    const last = created[created.length - 1]!;
    expect(last.options.userId).toBe("user-b");
    expect(last.port as ControlPort).toBe(second.port);
    expect(created.some((entry) => entry.port !== firstPort)).toBe(true);
  } finally {
    app.root.unmount();
  }
});

test("billing composition chooses the desktop adapter, preserves store/web/supplied ports, and stays null for SSR", () => {
  const desktop = resolveBillingPort({
    storePlatform: null,
    realm: "desktop",
    nativeWebview: true,
    hasWindow: true
  });
  expect(desktop).not.toBeNull();
  expect(desktop?.externalCheckout).toBe(true);
  expect(typeof desktop?.openRazorpayCheckout).toBe("function");
  expect(desktop?.purchase).toBeUndefined();

  const android = resolveBillingPort({
    storePlatform: "android",
    realm: "android",
    nativeWebview: true,
    hasWindow: true
  });
  expect(android).not.toBeNull();
  expect(android?.externalCheckout).toBeUndefined();
  expect(typeof android?.purchase).toBe("function");

  const ios = resolveBillingPort({
    storePlatform: "ios",
    realm: "ios",
    nativeWebview: true,
    hasWindow: true
  });
  expect(ios).not.toBeNull();
  expect(ios?.externalCheckout).toBeUndefined();
  expect(typeof ios?.purchase).toBe("function");

  const web = resolveBillingPort({
    storePlatform: null,
    realm: "web",
    nativeWebview: false,
    hasWindow: true
  });
  expect(web).not.toBeNull();
  expect(web?.externalCheckout).toBeUndefined();
  expect(web?.purchase).toBeUndefined();
  expect(typeof web?.openRazorpayCheckout).toBe("function");

  // A browser adapter stays null in SSR and in a native webview without a
  // resolved store or desktop realm; the shell never guesses a cookie route.
  expect(
    resolveBillingPort({
      storePlatform: null,
      realm: "web",
      nativeWebview: false,
      hasWindow: false
    })
  ).toBeNull();
  expect(
    resolveBillingPort({
      storePlatform: null,
      realm: "unsupported",
      nativeWebview: true,
      hasWindow: true
    })
  ).toBeNull();

  const supplied = {
    getOverview: async () => ({ kind: "unknown" as const }),
    checkout: async () => ({ kind: "unknown" as const })
  };
  expect(
    resolveBillingPort({
      supplied,
      storePlatform: null,
      realm: "desktop",
      nativeWebview: true,
      hasWindow: true
    })
  ).toBe(supplied);
});

test("workspace opener composition uses desktop paths, Android picker mode, and stays null for iOS and web", async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const uri = "content://com.android.providers.downloads.documents/document/42";
  const invoke = async (command: string, args: Record<string, unknown>) => {
    calls.push({ command, args });
    if (command === PICK_DOCUMENT_URI_COMMAND) return uri;
    if (command === OPEN_PICKED_URI_COMMAND && args.uri !== uri) {
      throw new Error("agent-invalid-input");
    }
    return null;
  };

  const desktop = resolveWorkspaceOpen("desktop", invoke);
  expect(desktop).not.toBeNull();
  expect(desktop?.pickDocument).toBeUndefined();
  await desktop?.open("/Projects/Pilot/notes.md");

  const android = resolveWorkspaceOpen("android", invoke);
  expect(android).not.toBeNull();
  expect(typeof android?.pickDocument).toBe("function");
  const picked = await android?.pickDocument?.();
  expect(picked).toBe(uri);
  await android?.open(picked ?? "");

  expect(calls).toEqual([
    { command: OPEN_EXTERNAL_PATH_COMMAND, args: { path: "/Projects/Pilot/notes.md" } },
    { command: PICK_DOCUMENT_URI_COMMAND, args: {} },
    { command: OPEN_PICKED_URI_COMMAND, args: { uri } }
  ]);
  expect(resolveWorkspaceOpen("ios", invoke)).toBeNull();
  expect(resolveWorkspaceOpen("web", invoke)).toBeNull();
  expect(resolveWorkspaceOpen("unsupported", invoke)).toBeNull();
});

describe("one-workspace onboarding gate", () => {
  async function renderGate(access: ReturnType<typeof createFakeWorkspaceAccess>) {
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      workspaceAccess: access
    });
    return { root, values };
  }

  function createPorts(input: {
    access: ReturnType<typeof createFakeWorkspaceAccess>;
    values: ReturnType<typeof createMemoryAccountSecretKeyValueStore>;
    envelopes: ReturnType<typeof memoryEnvelopeClient>;
    secret: Uint8Array;
    recovery: Uint8Array;
    acquired: string[];
  }): M1AppPorts {
    return {
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: capturingStream([]),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => input.values,
      envelopeClient: input.envelopes,
      generateAccountSecret: () => input.secret,
      generateRecoveryKey: () => input.recovery,
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      workspaceAccess: input.access,
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(input.secret)
        } as unknown as M1EvoluRuntime["evolu"],
        input.acquired
      )
    };
  }

  test("none state auto-creates and shows only the recovery key card", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient();
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(
      createPorts({
        access,
        values,
        envelopes,
        secret: fixedBytes(31),
        recovery: fixedBytes(32),
        acquired: []
      })
    );
    await pollUntil(
      () => text(root).includes("Save your recovery key"),
      "the auto-created recovery key reveal"
    );
    const t = text(root);
    expect(t).toContain("Save your recovery key");
    expect(t).not.toContain("Start using Cottage");
    expect(t).not.toContain("Create account");
    expect(t).not.toContain("Link this device");
    expect(t).not.toContain("Use recovery key");
    expect(root.root.findAllByProps({ "aria-current": "step" })).toHaveLength(0);
    expect(access.claimCalls.length).toBe(1);
  });

  test("create loading is a quiet status over the blurred backdrop without step chrome", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient();
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const gate = deferred();
    const originalClaim = access.claim.bind(access);
    let claimStarted = false;
    access.claim = async (input) => {
      claimStarted = true;
      await gate.promise;
      return originalClaim(input);
    };
    const root = await renderM1App(
      createPorts({
        access,
        values,
        envelopes,
        secret: fixedBytes(31),
        recovery: fixedBytes(32),
        acquired: []
      })
    );
    await pollUntil(() => claimStarted, "the automatic claim");
    await flush(10);

    const surface = root.root.findByProps({ "data-testid": "m1-create-onboarding" });
    expect(surface.props.tabIndex).toBe(-1);
    expect(surface.props.role).toBe("region");
    expect(surface.props["aria-label"]).toBe("Creating your account");
    expect(typeof surface.props.onKeyDown).toBe("function");
    const status = surface.findAllByProps({ role: "status" });
    expect(status).toHaveLength(1);
    expect(visibleText(status[0]).trim()).toBe("Creating your account");
    const card = root.root.findByProps({ "data-testid": "m1-create-card" });
    expect(card.props["aria-busy"]).toBe(true);
    expect(card.findAllByType("button")).toHaveLength(0);
    expect(text(root)).toContain("Creating your account");
    const t = text(root);
    expect(t).not.toContain("Start using Cottage");
    expect(t).not.toContain("Create account");
    expect(t).not.toContain("Start");
    expect(t).not.toContain("Recovery key");
    expect(t).not.toContain("Done");
    const backdrop = root.root.findByProps({ "data-testid": "m1-recovery-backdrop" });
    expect(backdrop.props["aria-hidden"]).toBe("true");
    expect(visibleText(backdrop).trim()).toBe("");
    expect(root.root.findAllByProps({ "aria-current": "step" })).toHaveLength(0);

    await act(async () => {
      gate.resolve();
    });
    await pollUntil(
      () => text(root).includes("Save your recovery key"),
      "the recovery key reveal after loading"
    );
  });

  test("create failure offers retry over the backdrop and does not loop until retried", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient();
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    access.claimError = new WorkspaceAccessError("unavailable", "down");
    const root = await renderM1App(
      createPorts({
        access,
        values,
        envelopes,
        secret: fixedBytes(31),
        recovery: fixedBytes(32),
        acquired: []
      })
    );
    await pollUntil(
      () => text(root).includes("Couldn't create your account. Try again."),
      "the create error surface"
    );
    await flush(80);
    expect(access.claimCalls.length).toBe(1);
    const t = text(root);
    expect(t).toContain("Couldn't create your account. Try again.");
    expect(t).toContain("Try again");
    expect(t).not.toContain("Start using Cottage");
    expect(t).not.toContain("Create account");
    expect(t).not.toContain("Link this device");
    expect(t).not.toContain("Use recovery key");
    expect(t).not.toContain("Start");
    expect(t).not.toContain("Recovery key");
    expect(t).not.toContain("Done");
    expect(root.root.findAllByProps({ "aria-current": "step" })).toHaveLength(0);
    const surface = root.root.findByProps({ "data-testid": "m1-create-onboarding" });
    expect(surface.props.tabIndex).toBe(-1);
    expect(surface.props.role).toBe("region");
    expect(surface.props["aria-label"]).toBe("Account setup failed");
    const status = surface.findAllByProps({ role: "status" });
    expect(status).toHaveLength(1);
    expect(visibleText(status[0]).trim()).toBe("Account setup failed");
    const card = root.root.findByProps({ "data-testid": "m1-create-card" });
    expect(card.props["aria-busy"]).toBeUndefined();
    expect(card.findAllByProps({ role: "alert" })).toHaveLength(1);
    const backdrop = root.root.findByProps({ "data-testid": "m1-recovery-backdrop" });
    expect(backdrop.props["aria-hidden"]).toBe("true");
    expect(visibleText(backdrop).trim()).toBe("");

    access.claimError = null;
    await act(async () => {
      buttonContaining(root, "Try again")?.props.onClick();
    });
    await pollUntil(
      () => text(root).includes("Save your recovery key"),
      "the recovery key reveal after retry"
    );
    expect(access.claimCalls.length).toBe(2);
  });

  test("exists state shows join without create", async () => {
    const access = createFakeWorkspaceAccess({
      state: {
        kind: "exists",
        devices: [{ label: "Mac", lastSeenAt: "2026-11-28T12:00:00.000Z" }]
      }
    });
    const { root } = await renderGate(access);
    const t = text(root);
    expect(t).toContain("Link this device");
    expect(t).not.toContain("Create account");
    expect(t).not.toContain("Create account");
  });

  test("setup_incomplete without a local pending record shows the remote copy", async () => {
    const access = createFakeWorkspaceAccess({ state: { kind: "setup_incomplete" } });
    const { root } = await renderGate(access);
    expect(text(root)).toContain("Setup for this account didn't finish.");
  });

  test("resetting non-retryable shows check-again copy", async () => {
    const access = createFakeWorkspaceAccess({ state: { kind: "resetting", retryable: false } });
    const { root } = await renderGate(access);
    expect(text(root)).toContain("Account reset is still in progress. Check again soon.");
  });

  test("check error shows Retry and never offers create", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "none" },
      stateError: new WorkspaceAccessError("unavailable", "down")
    });
    const { root } = await renderGate(access);
    const t = text(root);
    expect(t).toContain("Couldn't open your account.");
    expect(t).toContain("Retry");
    expect(t).not.toContain("Create account");
  });

  test("a local pending record reloads to the pending setup screen", async () => {
    const secret = fixedBytes(31);
    const values = createMemoryAccountSecretKeyValueStore();
    const store = createAccountSecretStore(values, "user-a");
    await store.create({
      ...recordFor("user-a", secret),
      envelopeScope: "scope-x",
      setupPending: true
    });
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      workspaceAccess: access
    });
    expect(text(root)).toContain("Your setup didn't finish.");
  });

  test("create runs claim, pending save, PUT with scope, report, then reveal", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient();
    const secret = fixedBytes(31);
    const recovery = fixedBytes(32);
    const acquired: string[] = [];
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(
      createPorts({ access, values, envelopes, secret, recovery, acquired })
    );
    await pollUntil(
      () => text(root).includes("Save your recovery key"),
      "the automatic recovery key reveal"
    );

    expect(access.claimCalls.length).toBe(1);
    expect(access.reportCalls.length).toBe(1);
    expect(envelopes.puts).toBe(1);
    expect(envelopes.putScopes).toEqual(["scope-test"]);
    const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
    expect(stored.envelopeScope).toBe("scope-test");
    expect(stored.setupPending).toBeUndefined();
    expect(stored.acknowledgedAt).toBeNull();
    expect(text(root)).toContain("Save your recovery key");
  });

  test("a workspace_reset report discards the pending record and re-checks", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient();
    const secret = fixedBytes(31);
    const recovery = fixedBytes(32);
    const acquired: string[] = [];
    const access = createFakeWorkspaceAccess({
      state: { kind: "none" },
      reportOutcome: "workspace_reset"
    });
    const root = await renderM1App(
      createPorts({ access, values, envelopes, secret, recovery, acquired })
    );
    await pollUntil(
      () => text(root).includes("Couldn't create your account. Try again."),
      "the create error after a workspace_reset report"
    );
    await flush(80);

    expect(access.claimCalls.length).toBe(1);
    expect(access.reportCalls.length).toBe(1);
    expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
    expect(text(root)).toContain("Try again");
    expect(text(root)).not.toContain("Start using Cottage");
    expect(text(root)).not.toContain("Create account");
  });

  test("a PUT failure after claim keeps the pending record without re-claiming", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient([], { failPuts: 1 });
    const secret = fixedBytes(31);
    const recovery = fixedBytes(32);
    const acquired: string[] = [];
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(
      createPorts({ access, values, envelopes, secret, recovery, acquired })
    );
    await pollUntil(
      () => text(root).includes("Couldn't finish setup. Try again."),
      "the pending setup card"
    );

    expect(text(root)).toContain("Couldn't finish setup. Try again.");
    expect(access.claimCalls.length).toBe(1);
    expect(access.reportCalls.length).toBe(0);
    const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
    expect(stored?.setupPending).toBe(true);
  });

  test("a scope-deleted PUT after claim discards the pending record and re-checks", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    const envelopes = memoryEnvelopeClient([], { scopeDeletedPuts: 1 });
    const secret = fixedBytes(31);
    const recovery = fixedBytes(32);
    const acquired: string[] = [];
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(
      createPorts({ access, values, envelopes, secret, recovery, acquired })
    );
    await pollUntil(
      () => text(root).includes("Couldn't create your account. Try again."),
      "the create error after a scope-deleted PUT"
    );
    await flush(80);

    expect(access.claimCalls.length).toBe(1);
    expect(access.reportCalls.length).toBe(0);
    expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
    expect(text(root)).toContain("Try again");
    expect(text(root)).not.toContain("Create account");
    expect(text(root)).not.toContain("Couldn't finish setup. Try again.");
  });

  test("a pending record with artifacts re-PUTs, reports, and reveals after reload", async () => {
    const recovery = fixedBytes(32);
    const secret = fixedBytes(31);
    const values = createMemoryAccountSecretKeyValueStore();
    await createAccountSecretStore(values, "user-a").create({
      ...recordFor("user-a", secret, { locator: deriveLocator(recovery) }),
      envelopeScope: "scope-x",
      setupPending: true,
      pendingRecoveryKey: toBase64Url(recovery),
      pendingEnvelope: toBase64Url(FIXED_ENVELOPE)
    });
    const envelopes = memoryEnvelopeClient();
    const acquired: string[] = [];
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(
      createPorts({ access, values, envelopes, secret, recovery, acquired })
    );
    await flush(50);

    // The reload lands on the pending setup screen, not onboarding.
    expect(text(root)).toContain("Your setup didn't finish.");

    await act(async () => {
      buttonContaining(root, "Try again")?.props.onClick();
    });
    await flush(50);

    expect(envelopes.puts).toBe(1);
    expect(envelopes.putScopes).toEqual(["scope-x"]);
    expect(access.reportCalls.length).toBe(1);
    expect(text(root)).toContain("Save your recovery key");

    const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
    expect(stored?.setupPending).toBeUndefined();
    expect(stored?.pendingRecoveryKey).toBeUndefined();
    expect(stored?.pendingEnvelope).toBeUndefined();
    expect(stored?.envelopeScope).toBe("scope-x");
  });

  test("a PUT failure on resume keeps the pending record and never reveals", async () => {
    const recovery = fixedBytes(32);
    const secret = fixedBytes(31);
    const values = createMemoryAccountSecretKeyValueStore();
    await createAccountSecretStore(values, "user-a").create({
      ...recordFor("user-a", secret, { locator: deriveLocator(recovery) }),
      envelopeScope: "scope-x",
      setupPending: true,
      pendingRecoveryKey: toBase64Url(recovery),
      pendingEnvelope: toBase64Url(FIXED_ENVELOPE)
    });
    const envelopes = memoryEnvelopeClient([], { failPuts: 1 });
    const acquired: string[] = [];
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(
      createPorts({ access, values, envelopes, secret, recovery, acquired })
    );
    await flush(50);

    await act(async () => {
      buttonContaining(root, "Try again")?.props.onClick();
    });
    await flush(50);

    expect(envelopes.puts).toBe(1);
    expect(access.reportCalls.length).toBe(0);
    expect(text(root)).not.toContain("Save your recovery key");
    expect(text(root)).toContain("Your setup didn't finish.");

    const stored = (await createAccountSecretStore(values, "user-a").load()) as AccountSecretRecord;
    expect(stored?.setupPending).toBe(true);
    expect(stored?.pendingRecoveryKey).toBe(toBase64Url(recovery));
    expect(stored?.pendingEnvelope).toBe(toBase64Url(FIXED_ENVELOPE));
  });

  test("a scope-deleted PUT on resume discards the pending record and re-checks", async () => {
    const recovery = fixedBytes(32);
    const secret = fixedBytes(31);
    const values = createMemoryAccountSecretKeyValueStore();
    await createAccountSecretStore(values, "user-a").create({
      ...recordFor("user-a", secret, { locator: deriveLocator(recovery) }),
      envelopeScope: "scope-x",
      setupPending: true,
      pendingRecoveryKey: toBase64Url(recovery),
      pendingEnvelope: toBase64Url(FIXED_ENVELOPE)
    });
    const envelopes = memoryEnvelopeClient([], { scopeDeletedPuts: 1 });
    const acquired: string[] = [];
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(
      createPorts({ access, values, envelopes, secret, recovery, acquired })
    );
    await flush(50);

    expect(text(root)).toContain("Your setup didn't finish.");

    await act(async () => {
      buttonContaining(root, "Try again")?.props.onClick();
    });
    await flush(50);

    expect(envelopes.puts).toBe(1);
    expect(access.reportCalls.length).toBe(0);
    expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
    expect(text(root)).toContain("Couldn't create your account. Try again.");
    expect(text(root)).not.toContain("Create account");
    expect(text(root)).not.toContain("Your setup didn't finish.");
  });
});

describe("workspace join and read-only reset", () => {
  async function renderReadyWithWorkspace(
    options: {
      readonly access?: ReturnType<typeof createFakeWorkspaceAccess>;
      readonly checkAdmission?: () => Promise<
        | {
            readonly status: "admitted";
            readonly mode: "pass";
          }
        | {
            readonly status: "blocked";
            readonly reason: "workspace-reset";
            readonly message: string;
          }
      >;
      readonly deleteEvoluDatabase?: M1AppPorts["deleteEvoluDatabase"];
      readonly values?: ReturnType<typeof createMemoryAccountSecretKeyValueStore>;
      readonly secret?: Uint8Array;
      readonly reportRetryMs?: number;
    } = {}
  ) {
    const secret = options.secret ?? fixedBytes(61);
    const values = options.values ?? createMemoryAccountSecretKeyValueStore();
    if ((await createAccountSecretStore(values, "user-a").load()) === null) {
      await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
    }
    const acquired: string[] = [];
    const root = await renderM1App({
      auth: accountAuth("user-a", {}),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      envelopeClient: memoryEnvelopeClient(),
      checkAdmission:
        options.checkAdmission ?? (async () => ({ status: "admitted", mode: "pass" })),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      workspaceAccess: options.access,
      ...(options.deleteEvoluDatabase === undefined
        ? {}
        : { deleteEvoluDatabase: options.deleteEvoluDatabase }),
      ...(options.reportRetryMs === undefined ? {} : { reportRetryMs: options.reportRetryMs }),
      ...runtimePorts(
        { name: "fake", appOwner: createM1Owner(secret) } as unknown as M1EvoluRuntime["evolu"],
        acquired
      )
    });
    return { root, values, secret, acquired };
  }

  test("join screen shows the heading, email, roster, and inline recovery errors", async () => {
    const access = createFakeWorkspaceAccess({
      state: {
        kind: "exists",
        devices: [
          { label: "Safari on iPhone", lastSeenAt: "2026-12-10T12:00:00.000Z" },
          { label: "Chrome on macOS", lastSeenAt: "2026-12-31T10:00:00.000Z" }
        ]
      }
    });
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App({
      auth: accountAuthAs("user-a", "you@example.com"),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => values,
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      workspaceAccess: access
    });
    const t = screenText(root);
    expect(t).toContain("Your account is already set up");
    expect(t).toContain("you@example.com");
    expect(t).toContain("Chrome on macOS");
    expect(t).toContain("Safari on iPhone");
    expect(t.indexOf("Chrome on macOS")).toBeLessThan(t.indexOf("Safari on iPhone"));
    expect(t).not.toContain("Create account");
    expect(t).not.toContain("Start using Cottage");
    const wordmark = root.root.findByProps({ "aria-label": "Cottage" });
    expect(wordmark.props.className).toContain("mb-4");
    expect(wordmark.props.className).not.toContain("mb-8");

    const toggle = root.root
      .findAllByType("button")
      .find((node) => visibleText(node).includes("Use recovery key"));
    await act(async () => {
      toggle?.props.onClick();
    });
    const textarea = root.root.findByProps({ id: "m1-recovery-key-input" });
    expect(textarea.props.placeholder).toBe("Paste recovery key");
    await act(async () => {
      textarea.props.onChange({ target: { value: "not-a-real-key" } });
    });
    const useKey = root.root
      .findAllByType("button")
      .find((node) => visibleText(node).trim() === "Use key");
    await act(async () => {
      useKey?.props.onClick();
    });
    await flush(30);
    expect(screenText(root)).toContain("That key didn't work. Check you pasted all of it.");
    expect(screenText(root)).not.toContain(
      "Your account is already set up".replace("already ", "not ")
    );
  });

  test("a ready workspace reports in the background and saves the returned scope", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "none" },
      reportEnvelopeScope: "scope-background"
    });
    const secret = fixedBytes(62);
    const { root, values } = await renderReadyWithWorkspace({ access, secret });
    await pollUntil(() => access.reportCalls.length === 1, "the background report");
    await flush(20);
    expect(access.reportCalls.length).toBe(1);
    const call = access.reportCalls[0]!;
    expect(call.ownerAuthPub.length).toBe(43);
    expect(call.deviceId.length).toBeGreaterThan(0);
    expect(call.label.length).toBeGreaterThan(0);
    const record = await createAccountSecretStore(values, "user-a").load();
    expect(record?.envelopeScope).toBe("scope-background");
    expect(record?.acknowledgedAt).not.toBeNull();
    root.unmount();
  });

  test("a transient report failure retries and saves the returned scope on success", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "none" },
      reportOutcome: "error",
      reportError: new WorkspaceAccessError("unavailable", "down"),
      reportEnvelopeScope: "scope-after-retry"
    });
    const secret = fixedBytes(63);
    const { root, values } = await renderReadyWithWorkspace({
      access,
      secret,
      reportRetryMs: 20
    });
    await pollUntil(() => access.reportCalls.length === 1, "the first failed report");
    expect((await createAccountSecretStore(values, "user-a").load())?.envelopeScope).toBeFalsy();

    access.reportOutcome = "active";
    access.reportError = null;
    await pollUntil(() => access.reportCalls.length >= 2, "the retried background report");
    await flush(40);
    expect(access.reportCalls.length).toBe(2);
    expect((await createAccountSecretStore(values, "user-a").load())?.envelopeScope).toBe(
      "scope-after-retry"
    );
    root.unmount();
  });

  test("a reset verdict stops background report retries", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "none" },
      reportOutcome: "workspace_reset"
    });
    const { root } = await renderReadyWithWorkspace({ access, reportRetryMs: 5 });
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-workspace-reset-banner" }).length > 0,
      "the reset banner"
    );
    await flush(60);
    expect(access.reportCalls.length).toBe(1);
    root.unmount();
  });

  test("unmounting clears a pending report retry", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "none" },
      reportOutcome: "error",
      reportError: new WorkspaceAccessError("unavailable", "down")
    });
    const { root } = await renderReadyWithWorkspace({ access, reportRetryMs: 30 });
    await pollUntil(() => access.reportCalls.length === 1, "the failed report");
    root.unmount();
    await flush(80);
    expect(access.reportCalls.length).toBe(1);
  });

  test("a report reset switches to read-only and preserves the visible draft", async () => {
    let resolveReport!: (result: { kind: "workspace_reset" }) => void;
    const reportPromise = new Promise<{ kind: "workspace_reset" }>((resolve) => {
      resolveReport = resolve;
    });
    const access = {
      getState: async () => ({ kind: "ok" as const, state: { kind: "none" as const } }),
      claim: async () => ({
        kind: "error" as const,
        error: new WorkspaceAccessError("unavailable", "x")
      }),
      reportDevice: () => reportPromise,
      reset: async () => ({ kind: "ok" as const })
    };
    const { root } = await renderReadyWithWorkspace({
      access: access as unknown as ReturnType<typeof createFakeWorkspaceAccess>
    });
    const textarea = await waitFor(
      () =>
        root.root
          .findAllByType("textarea")
          .find((node) => node.props["aria-label"] === "Message Cottage"),
      "the message textarea"
    );
    await act(async () => {
      textarea.props.onChange({ target: { value: "keep this draft" } });
    });
    await act(async () => {
      resolveReport({ kind: "workspace_reset" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const t = screenText(root);
    expect(t).toContain("Your account was reset on another device.");
    expect(t).toContain("This device is read-only.");
    const banner = root.root.findByProps({ "data-testid": "m1-workspace-reset-banner" });
    expect(banner.props.role).toBe("status");
    const after = root.root
      .findAllByType("textarea")
      .find((node) => node.props["aria-label"] === "Message Cottage");
    expect(after?.props.value).toBe("keep this draft");
    expect(after?.props.disabled).toBe(true);
    root.unmount();
  });

  test("a blocked admission with workspace-reset enters read-only", async () => {
    const { root } = await renderReadyWithWorkspace({
      checkAdmission: async () => ({
        status: "blocked",
        reason: "workspace-reset",
        message: "This workspace was reset on another device."
      })
    });
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-workspace-reset-banner" }).length > 0,
      "the reset banner"
    );
    expect(screenText(root)).toContain("This device is read-only.");
    root.unmount();
  });

  test("sign out and clear confirms, keeps state on failure, then clears on success", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "none" },
      reportOutcome: "workspace_reset"
    });
    let failDelete = true;
    let deletes = 0;
    const { root, values } = await renderReadyWithWorkspace({
      access,
      deleteEvoluDatabase: async () => {
        deletes += 1;
        return failDelete ? { ok: false, message: "locked" } : { ok: true };
      }
    });
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-workspace-reset-banner" }).length > 0,
      "the reset banner"
    );
    const banner = root.root.findByProps({ "data-testid": "m1-workspace-reset-banner" });
    const bannerButton = banner
      .findAllByType("button")
      .find((node) => visibleText(node).includes("Sign out and clear"));
    await act(async () => {
      bannerButton?.props.onClick();
    });
    let dialog = root.root.findByProps({ "data-testid": "m1-sign-out-clear-dialog" });
    expect(dialog.props.role).toBe("alertdialog");
    const cancel = dialog
      .findAllByType("button")
      .find((node) => visibleText(node).trim() === "Cancel");
    await act(async () => {
      cancel?.props.onClick();
    });
    expect(root.root.findAllByProps({ "data-testid": "m1-sign-out-clear-dialog" }).length).toBe(0);

    await act(async () => {
      bannerButton?.props.onClick();
    });
    dialog = root.root.findByProps({ "data-testid": "m1-sign-out-clear-dialog" });
    const confirm = () =>
      root.root
        .findByProps({ "data-testid": "m1-sign-out-clear-dialog" })
        .findAllByType("button")
        .find((node) => visibleText(node).trim() === "Sign out and clear");
    await act(async () => {
      confirm()?.props.onClick();
    });
    await flush(30);
    expect(deletes).toBe(1);
    expect(screenText(root)).toContain("Couldn't clear this device. Try again.");
    expect(root.root.findAllByProps({ "data-testid": "m1-sign-out-clear-dialog" }).length).toBe(1);
    expect(await createAccountSecretStore(values, "user-a").load()).not.toBeNull();

    failDelete = false;
    await act(async () => {
      confirm()?.props.onClick();
    });
    await flush(30);
    expect(deletes).toBe(2);
    expect(await createAccountSecretStore(values, "user-a").load()).toBeNull();
    root.unmount();
  });
});

describe("workspace destructive reset", () => {
  function resetPorts(input: {
    readonly access: ReturnType<typeof createFakeWorkspaceAccess>;
    readonly values: ReturnType<typeof createMemoryAccountSecretKeyValueStore>;
    readonly secret?: Uint8Array;
    readonly deleteEvoluDatabase?: M1AppPorts["deleteEvoluDatabase"];
  }): M1AppPorts {
    const secret = input.secret ?? fixedBytes(81);
    const acquired: string[] = [];
    return {
      auth: accountAuth("user-a", {}),
      connect: async () => connection,
      streamChat: capturingStream([]),
      digestStorage: null,
      createAccountSecretKeyValueStore: () => input.values,
      envelopeClient: memoryEnvelopeClient(),
      generateAccountSecret: () => secret,
      generateRecoveryKey: () => fixedBytes(82),
      checkAdmission: async () => ({ status: "admitted", mode: "pass" }),
      relayReady: () => true,
      relayWsUrl: "ws://127.0.0.1:4400/",
      relayConfigError: null,
      workspaceAccess: input.access,
      ...(input.deleteEvoluDatabase === undefined
        ? {}
        : { deleteEvoluDatabase: input.deleteEvoluDatabase }),
      ...runtimePorts(
        {
          name: "fake",
          appOwner: createM1Owner(secret)
        } as unknown as M1EvoluRuntime["evolu"],
        acquired
      )
    };
  }

  function exactButton(root: ReactTestRenderer, label: string) {
    return root.root.findAllByType("button").find((node) => visibleText(node).trim() === label);
  }

  function testIdButton(root: ReactTestRenderer, testId: string, label: string) {
    const container = root.root.findByProps({ "data-testid": testId });
    return container.findAllByType("button").find((node) => visibleText(node).trim() === label);
  }

  async function openJoinReset(root: ReactTestRenderer): Promise<void> {
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-join-reset-trigger" }).length > 0,
      "the join reset trigger"
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-join-reset-trigger" }).props.onClick();
    });
  }

  test("join reset dialog has exact copy, cancels, and auto-creates after reset succeeds", async () => {
    const access = createFakeWorkspaceAccess({
      state: {
        kind: "exists",
        devices: [{ label: "Chrome on macOS", lastSeenAt: "2026-12-31T10:00:00.000Z" }]
      }
    });
    const events: string[] = [];
    const originalReset = access.reset.bind(access);
    access.reset = async () => {
      events.push("reset");
      return originalReset();
    };
    const originalClaim = access.claim.bind(access);
    access.claim = async (input) => {
      events.push("claim");
      return originalClaim(input);
    };
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App(resetPorts({ access, values }));
    await openJoinReset(root);

    const dialog = root.root.findByProps({ "data-testid": "m1-workspace-reset-dialog" });
    expect(dialog.props.role).toBe("alertdialog");
    const t = screenText(root);
    expect(t).toContain("Delete threads and reset?");
    expect(t).toContain(
      "Threads are deleted from Cottage. Other devices stop updating and keep the threads saved on them. This can't be undone."
    );
    expect(t).toContain("Cancel");
    expect(t).toContain("Delete and reset");

    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Cancel")?.props.onClick();
    });
    expect(root.root.findAllByProps({ "data-testid": "m1-workspace-reset-dialog" }).length).toBe(0);
    expect(access.resetCalls).toBe(0);

    await openJoinReset(root);
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(80);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(1);
    expect(events.slice(0, 2)).toEqual(["reset", "claim"]);
    expect(screenText(root)).toContain("Save your recovery key");
    const stored = await createAccountSecretStore(values, "user-a").load();
    expect(stored?.envelopeScope).toBe("scope-test");
    expect(stored?.setupPending).toBeUndefined();
    root.unmount();
  });

  test("join reset locks dialog and blocks dismissal while running", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "exists", devices: [] }
    });
    const gate = deferred();
    let resetCalls = 0;
    access.reset = async () => {
      resetCalls += 1;
      await gate.promise;
      return { kind: "ok" };
    };
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App(resetPorts({ access, values }));
    await openJoinReset(root);
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(5);
    expect(resetCalls).toBe(1);
    const dialog = root.root.findByProps({ "data-testid": "m1-workspace-reset-dialog" });
    const t = screenText(root);
    expect(t).toContain("Resetting…");
    const buttons = dialog.findAllByType("button");
    expect(buttons.every((node) => node.props.disabled === true)).toBe(true);
    await act(async () => {
      dialog.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
      dialog.props.onClick({ target: dialog, currentTarget: dialog });
    });
    expect(root.root.findAllByProps({ "data-testid": "m1-workspace-reset-dialog" }).length).toBe(1);
    expect(resetCalls).toBe(1);
    await act(async () => {
      gate.resolve();
    });
    await flush(80);
    expect(access.claimCalls.length).toBe(1);
    expect(screenText(root)).toContain("Save your recovery key");
    root.unmount();
  });

  test("join reset maps quota, legacy, and post-preflight failures inline and retries reset only", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "exists", devices: [] }
    });
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App(resetPorts({ access, values }));

    access.resetError = new WorkspaceAccessError("quota_reset_limited", "limited", null);
    await openJoinReset(root);
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(20);
    expect(screenText(root)).toContain("You can reset only once every 24 hours. Try again later.");
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-workspace-reset-dialog" }).length).toBe(1);

    access.resetError = new WorkspaceAccessError("reset_unsupported_legacy", "old");
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(20);
    expect(screenText(root)).toContain(
      "Reset isn't available for this account yet. Nothing was deleted. Use your recovery key on this device, or open Cottage on another signed-in device, then try again. If you have neither, reset isn't possible."
    );
    expect(access.resetCalls).toBe(2);
    expect(access.claimCalls.length).toBe(0);

    access.resetError = new WorkspaceAccessError("reset_incomplete", "incomplete");
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(20);
    expect(screenText(root)).toContain("Reset didn't finish. Try again.");
    expect(access.resetCalls).toBe(3);
    expect(access.claimCalls.length).toBe(0);

    access.resetError = null;
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(80);
    expect(access.resetCalls).toBe(4);
    expect(access.claimCalls.length).toBe(1);
    expect(screenText(root)).toContain("Save your recovery key");
    root.unmount();
  });

  test("reset success then claim failure uses the reset-created copy and retry never resets again", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "exists", devices: [] }
    });
    access.claimError = new WorkspaceAccessError("unavailable", "down");
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App(resetPorts({ access, values }));
    await openJoinReset(root);
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(80);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(1);
    expect(screenText(root)).toContain(
      "Your old account was reset, but the new one couldn't be created. Try again."
    );
    access.claimError = null;
    await act(async () => {
      exactButton(root, "Try again")?.props.onClick();
    });
    await flush(80);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(2);
    expect(screenText(root)).toContain("Save your recovery key");
    root.unmount();
  });

  test("reset then pending setup failure keeps the pending retry copy", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "exists", devices: [] }
    });
    const values = createMemoryAccountSecretKeyValueStore();
    const ports = {
      ...resetPorts({ access, values }),
      envelopeClient: memoryEnvelopeClient([], { failPuts: 1 })
    };
    const root = await renderM1App(ports);
    await openJoinReset(root);
    await act(async () => {
      testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
    });
    await flush(80);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(1);
    expect(screenText(root)).toContain("Couldn't finish setup. Try again.");
    expect(screenText(root)).not.toContain(
      "Your old account was reset, but the new one couldn't be created. Try again."
    );
    const stored = await createAccountSecretStore(values, "user-a").load();
    expect(stored?.setupPending).toBe(true);
    root.unmount();
  });

  test("setup-incomplete delete resets then auto-creates, and a legacy refusal stays inline", async () => {
    const access = createFakeWorkspaceAccess({ state: { kind: "setup_incomplete" } });
    access.resetError = new WorkspaceAccessError("reset_unsupported_legacy", "old");
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App(resetPorts({ access, values }));
    await pollUntil(() => screenText(root).includes("Delete and start again"), "the gate");
    await act(async () => {
      exactButton(root, "Delete and start again")?.props.onClick();
    });
    await flush(40);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(0);
    expect(screenText(root)).toContain("Reset isn't available for this account yet.");
    expect(screenText(root)).toContain("Setup for this account didn't finish.");

    access.resetError = null;
    await act(async () => {
      exactButton(root, "Delete and start again")?.props.onClick();
    });
    await flush(80);
    expect(access.resetCalls).toBe(2);
    expect(access.claimCalls.length).toBe(1);
    expect(screenText(root)).toContain("Save your recovery key");
    root.unmount();
  });

  test("resetting gate retry maps failure and later succeeds to create", async () => {
    const access = createFakeWorkspaceAccess({
      state: { kind: "resetting", retryable: true }
    });
    access.resetError = new WorkspaceAccessError("reset_incomplete", "incomplete");
    const values = createMemoryAccountSecretKeyValueStore();
    const root = await renderM1App(resetPorts({ access, values }));
    await pollUntil(() => screenText(root).includes("Try again"), "the resetting gate");
    await act(async () => {
      exactButton(root, "Try again")?.props.onClick();
    });
    await flush(40);
    expect(access.resetCalls).toBe(1);
    expect(screenText(root)).toContain("Reset didn't finish. Try again.");
    expect(screenText(root)).toContain("Your account is resetting. This can take a moment.");

    access.resetError = null;
    access.state = { kind: "none" };
    await act(async () => {
      exactButton(root, "Try again")?.props.onClick();
    });
    await pollUntil(
      () => screenText(root).includes("Save your recovery key"),
      "the reset recovery key reveal"
    );
    expect(access.resetCalls).toBe(2);
    expect(access.claimCalls.length).toBe(1);
    root.unmount();
  });

  test("start-over with access resets before cleanup and auto-creates; refusal keeps the old state", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set(accountSecretKey("user-a"), {
      userId: "user-a",
      accountSecret: "not-a-secret",
      locator: FIXED_LOCATOR,
      envelopeVersion: ENVELOPE_VERSION,
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    });
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    access.resetError = new WorkspaceAccessError("reset_unsupported_legacy", "old");
    const root = await renderM1App(resetPorts({ access, values }));
    await pollUntil(() => screenText(root).includes("Cottage can't unlock this device"), "corrupt");
    await act(async () => {
      buttonContaining(root, "Start over")?.props.onClick();
    });
    await flush(20);
    await act(async () => {
      buttonContaining(root, "Start over")?.props.onClick();
    });
    await flush(40);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(0);
    expect(screenText(root)).toContain("Reset isn't available for this account yet.");
    expect(await values.get(accountSecretKey("user-a"))).toBeDefined();

    access.resetError = null;
    await act(async () => {
      buttonContaining(root, "Start over")?.props.onClick();
    });
    await pollUntil(
      () => screenText(root).includes("Save your recovery key"),
      "the auto-created reveal"
    );
    expect(access.resetCalls).toBe(2);
    expect(access.claimCalls.length).toBe(1);
    expect(await values.get(accountSecretKey("user-a"))).toBeDefined();
    root.unmount();
  });

  test("replace intent with access resets before claim, clears the intent, and fails closed", async () => {
    const session = installSessionStorage();
    try {
      session.store.setItem(
        REPLACE_INTENT_KEY,
        JSON.stringify({ userId: "user-a", previousOwnerId: null })
      );
      const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
      access.resetError = new WorkspaceAccessError("unavailable", "down");
      const values = createMemoryAccountSecretKeyValueStore();
      const root = await renderM1App(resetPorts({ access, values }));
      await pollUntil(
        () => screenText(root).includes("Reset didn't finish. Try again."),
        "the create error surface"
      );
      await flush(40);
      expect(access.resetCalls).toBe(1);
      expect(access.claimCalls.length).toBe(0);
      expect(screenText(root)).toContain("Reset didn't finish. Try again.");
      expect(screenText(root)).not.toContain("Create account");
      expect(session.store.getItem(REPLACE_INTENT_KEY)).not.toBeNull();

      access.resetError = null;
      await act(async () => {
        exactButton(root, "Try again")?.props.onClick();
      });
      await flush(80);
      expect(access.resetCalls).toBe(2);
      expect(access.claimCalls.length).toBe(1);
      expect(session.store.getItem(REPLACE_INTENT_KEY)).toBeNull();
      expect(screenText(root)).toContain("Save your recovery key");
      root.unmount();
    } finally {
      session.restore();
    }
  });

  test("removed-device delete clears local data only and lands an existing workspace on join", async () => {
    const secret = fixedBytes(83);
    const values = createMemoryAccountSecretKeyValueStore();
    await createAccountSecretStore(values, "user-a").save(recordFor("user-a", secret));
    const events: string[] = [];
    const access = createFakeWorkspaceAccess({
      state: {
        kind: "exists",
        devices: [{ label: "Safari on iPhone", lastSeenAt: "2026-12-10T12:00:00.000Z" }]
      }
    });
    const originalReset = access.reset.bind(access);
    access.reset = async () => {
      events.push("reset");
      return originalReset();
    };
    const devices: DevicesPort = {
      list: async () => ({ kind: "ok", devices: [] }),
      remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
      status: async () => ({ kind: "ok", revoked: true, revokedAt: null })
    };
    const ports: M1AppPorts = {
      ...resetPorts({
        access,
        values,
        secret,
        deleteEvoluDatabase: async () => {
          events.push("delete");
          return { ok: true };
        }
      }),
      devices,
      deviceCert: {
        mint: async (request) => {
          const notAfter = Math.floor(Date.now() / 1000) + 86_400;
          return {
            cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
            notAfter,
            enforced: true
          };
        }
      },
      disposeRuntime: async () => {
        events.push("dispose");
      }
    };
    const root = await renderM1App(ports);
    await pollUntil(
      () => root.root.findAllByProps({ "data-testid": "m1-removed-device" }).length > 0,
      "the removed-device screen"
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-removed-delete" }).props.onClick();
    });
    await flush();
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-removed-confirm-button" }).props.onClick();
    });
    await pollUntil(
      () => screenText(root).includes("Your account is already set up"),
      "the existing-workspace join screen"
    );
    expect(access.resetCalls).toBe(0);
    expect(access.claimCalls.length).toBe(0);
    expect(events).not.toContain("reset");
    expect(events).toContain("delete");
    expect(screenText(root)).toContain("Safari on iPhone");
    expect(screenText(root)).not.toContain("Save your recovery key");
    expect(screenText(root)).not.toContain("Create workspace");
    root.unmount();
  });

  test("legacy mnemonic reset with access fails closed on refusal then auto-creates", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set("mnemonic:user-a", {
      userId: "user-a",
      mnemonic: "abandon abandon",
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    });
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    access.resetError = new WorkspaceAccessError("reset_unsupported_legacy", "old");
    const root = await renderM1App(resetPorts({ access, values }));
    await pollUntil(
      () => screenText(root).includes("This device was set up with an older version of Cottage"),
      "the legacy owner gate"
    );
    await act(async () => {
      buttonContaining(root, "Reset this account and start over")?.props.onClick();
    });
    await flush(20);
    await act(async () => {
      buttonContaining(root, "Reset and start over")?.props.onClick();
    });
    await flush(40);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(0);
    expect(await values.get("mnemonic:user-a")).toBeDefined();
    expect(screenText(root)).toContain("Reset isn't available for this account yet.");

    access.resetError = null;
    await act(async () => {
      buttonContaining(root, "Reset and start over")?.props.onClick();
    });
    await pollUntil(
      () => screenText(root).includes("Save your recovery key"),
      "the legacy reset auto-create reveal"
    );
    expect(access.resetCalls).toBe(2);
    expect(access.claimCalls.length).toBe(1);
    expect(await values.get("mnemonic:user-a")).toBeUndefined();
    root.unmount();
  });

  test("legacy reset keeps the reset state when local cleanup fails and retry skips reset", async () => {
    const values = createMemoryAccountSecretKeyValueStore();
    await values.set("mnemonic:user-a", {
      userId: "user-a",
      mnemonic: "abandon abandon",
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    });
    const originalDelete = values.delete.bind(values);
    let failDelete = false;
    values.delete = async (key) => {
      if (failDelete && key === "mnemonic:user-a") {
        failDelete = false;
        throw new Error("delete failed");
      }
      return originalDelete(key);
    };
    const access = createFakeWorkspaceAccess({ state: { kind: "none" } });
    const root = await renderM1App(resetPorts({ access, values }));
    await pollUntil(
      () => screenText(root).includes("This device was set up with an older version of Cottage"),
      "the legacy owner gate"
    );
    await act(async () => {
      buttonContaining(root, "Reset this account and start over")?.props.onClick();
    });
    await flush(20);
    failDelete = true;
    await act(async () => {
      buttonContaining(root, "Reset and start over")?.props.onClick();
    });
    await flush(40);
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(0);
    expect(screenText(root)).toContain("The local device data could not be deleted.");
    expect(await values.get("mnemonic:user-a")).toBeDefined();

    await act(async () => {
      buttonContaining(root, "Reset and start over")?.props.onClick();
    });
    await pollUntil(
      () => screenText(root).includes("Save your recovery key"),
      "the retried cleanup reveal"
    );
    expect(access.resetCalls).toBe(1);
    expect(access.claimCalls.length).toBe(1);
    expect(await values.get("mnemonic:user-a")).toBeUndefined();
    root.unmount();
  });

  test("join reset failure stays inline and dismissal returns focus to the trigger", async () => {
    const focused: string[] = [];
    const active: { current: FakeNode | null } = { current: null };
    const trigger = fakeNode("trigger", active, focused);
    const cancel = fakeNode("cancel", active, focused);
    const createNodeMock = (element: ReactElement): FakeNode | null => {
      if (element.type !== "button") return null;
      const props = element.props as Record<string, unknown>;
      if (props["data-testid"] === "m1-join-reset-trigger") return trigger;
      if (props.children === "Cancel") return cancel;
      return null;
    };
    const access = createFakeWorkspaceAccess({ state: { kind: "exists", devices: [] } });
    access.resetError = new WorkspaceAccessError("quota_reset_limited", "limited", null);
    const values = createMemoryAccountSecretKeyValueStore();
    const restoreDocument = useFakeDocument(active);
    try {
      const root = await renderM1App(resetPorts({ access, values }), { createNodeMock });
      await pollUntil(
        () => root.root.findAllByProps({ "data-testid": "m1-join-reset-trigger" }).length > 0,
        "the join reset trigger"
      );
      active.current = trigger;
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-join-reset-trigger" }).props.onClick();
      });
      await flush(10);
      expect(active.current).toBe(cancel);
      await act(async () => {
        testIdButton(root, "m1-workspace-reset-dialog", "Delete and reset")?.props.onClick();
      });
      await flush(30);
      expect(screenText(root)).toContain(
        "You can reset only once every 24 hours. Try again later."
      );
      expect(root.root.findAllByProps({ role: "alert" }).length).toBe(1);
      await act(async () => {
        testIdButton(root, "m1-workspace-reset-dialog", "Cancel")?.props.onClick();
      });
      await flush(10);
      expect(root.root.findAllByProps({ "data-testid": "m1-workspace-reset-dialog" }).length).toBe(
        0
      );
      expect(active.current).toBe(trigger);
      expect(focused).toContain("trigger");
      root.unmount();
    } finally {
      restoreDocument();
    }
  });
});
