import { beforeEach, expect, jest, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { StrictMode } from "react";
import type { PointerEvent as ReactPointerEvent, ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  AttestationError,
  NetworkError,
  ReleaseTrustError,
  buildReleaseFailureReport,
  type VerificationReport
} from "./coreProxy";
import type { AuthPort } from "@/ports/auth";
import type { BillingOverview, BillingPlan, BillingPort, BillingTeamPort } from "@/ports/billing";
import { AuthFailure } from "@/ports/auth";
import { M1Composer } from "./M1Composer";
import {
  M1Chat,
  M1_MAX_KEPT_DRAFTS,
  groupIntoExchanges,
  type M1ChatAgent,
  type M1ChatHistory
} from "./M1Chat";
import type { AgentCommands } from "./agentCommands";
import type {
  AgentRemoteCommands,
  RemoteConnectOptions,
  RemoteRuleEffect,
  RemoteRuleView
} from "./agentRemote";
import { deviceToolsForAgent } from "./agentSurface";
import { DEVICE_TOOLS, type DeviceToolSpec } from "@/ports/deviceActionTools";
import type { AgentEventSource } from "./useAgentHistory";
import { agentMessageRowId } from "./evoluAgent";
import type { M1Evolu, ToolCallRow } from "./evoluSchema";
import type { MemoryRepository } from "./evoluMemory";
import { MEMORY_ENABLED_STORAGE_KEY } from "./memory/memoryEnabled";
import { MEMORY_BLOCK_HEADING } from "./memory/prompt";
import type { MemoryRecord } from "./memory/types";
import { ChatFailure, streamM1Chat, type M1Connection } from "./inference";
import { cachedEntitled, clearToken } from "./token";
import {
  M1_MAX_STORED_CONVERSATIONS,
  M1_MAX_STORED_MESSAGES,
  conversationQuarantineKey,
  conversationStorageKey,
  writeConversations,
  type ConversationRecord,
  type ConversationStorage,
  type ProjectRecord
} from "./conversationStore";
import { appendMessage, newConversation, type Conversation, type Message } from "./session";
import { M1_MODEL_STORAGE_KEY, M1_MODEL_STORAGE_VERSION } from "./models";
import { photoDraftFromResult } from "./photos";
import { M1_PROXY_URL } from "./config";
import { M1_THINKING_STORAGE_KEY, M1_THINKING_STORAGE_VERSION } from "./thinking";
import { trustPinKey, writeTrustPin } from "./trustPin";
import { waitForPlatform } from "@/utils/platform";
import { M1_START_COPY } from "./chat/M1EmptyState";
import type { OfflineSessionStore } from "./offlineSession";
import { ProjectHome } from "./project/ProjectHome";
import { getProjectRoot, setProjectRoot, readProjectRoots } from "./projectWorkspace";
import { setRemoteTarget } from "./remote/remoteTarget";
import type { FolderPickerPort } from "@/ports/folderPicker";
import type {
  WorkspaceEntry,
  WorkspaceFile,
  WorkspacePort,
  WorkspacePreview
} from "@/ports/workspace";
import type { WorkspaceOpenPort } from "@/ports/workspaceOpen";
import {
  createNativeWorkspaceOpen,
  OPEN_PICKED_URI_COMMAND,
  PICK_DOCUMENT_URI_COMMAND
} from "@/adapters/native/workspaceOpen";
import type { DeviceCertificateNoticeCopy } from "./deviceCertificateCopy";
import { appBackStack } from "./backStack";
import { pendingReferralCode } from "./referral/attribution";
import { formatOfferMoment } from "./plan/offers/offerCopy";

const CODE_DIGEST = "ab".repeat(32);
const TEST_USER = "user-1";
const NOW = new Date(2026, 10, 30, 12, 0, 0);

function localIso(daysAgo: number, hour = 10): string {
  return new Date(2026, 10, 30 - daysAgo, hour, 0, 0).toISOString();
}

const fixtureReport = {
  metadata: {
    verifiedAt: "2026-11-27T13:00:00.000Z",
    host: "inference.tinfoil.sh"
  },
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
        {
          id: "hpke",
          format: "application/vnd.tinfoil.key.x25519-hpke.v1",
          data: "12".repeat(32)
        },
        {
          id: "tls",
          format: "application/vnd.tinfoil.key.spki-sha256.v1",
          data: "34".repeat(32)
        }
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

/**
 * The same verified connection, answering the model catalog. The injected
 * stream never reaches it, so its only job is `/v1/models`.
 */
const RELEASE_IDENTITY = {
  origin: "https://core.example",
  sequence: "42",
  release_id: "core-2026-12-a",
  key_id: "core-example-2026-01-a",
  root_id: "release-root-dev-2026-01",
  policy_sha256: "ab".repeat(32)
} as const;

function releaseConnection(): M1Connection {
  const base = fixtureReport.toJSON();
  const report = {
    ...fixtureReport,
    toJSON: () => ({
      ...base,
      metadata: { ...base.metadata, host: "core.example" },
      verified_facts: { ...base.verified_facts, release: { ...RELEASE_IDENTITY } }
    })
  } as unknown as VerificationReport;
  return {
    ...connection,
    host: "core.example",
    report,
    client: {
      ...connection.client,
      ensureVerified: async () => report,
      currentVerification: () => report
    }
  } as unknown as M1Connection;
}

const catalogConnection = {
  ...connection,
  client: {
    ...connection.client,
    fetch: async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "gpt-oss-120b",
                name: "GPT-OSS 120B",
                type: "chat",
                context_window: 131_072,
                reasoning: true,
                supported_efforts: ["low", "medium", "high"]
              },
              {
                id: "deepseek-v4-1-flash",
                name: "DeepSeek V4.1 Flash",
                type: "chat",
                context_window: 1_048_576
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    }
  }
} as unknown as M1Connection;

/** The verified connection whose catalog marks GPT-4o as reading photos. */
const multimodalConnection = {
  ...catalogConnection,
  client: {
    ...catalogConnection.client,
    fetch: async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "gpt-4o",
                name: "GPT-4o",
                type: "chat",
                context_window: 131_072,
                multimodal: true
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    }
  }
} as unknown as M1Connection;

test("a failed agent run retries with the photos stored on its message row", async () => {
  const PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
  await withModelPreference("gpt-4o", async () => {
    const { commands, calls } = agentCommands({ running: true, model: "gpt-4o", effort: null });
    const source = fakeAgentSource();
    const root = await render({
      billing: modelPolicyBilling("pro", [{ id: "gpt-4o", name: "GPT-4o", minPlan: "free" }]),
      connect: async () => multimodalConnection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: new MemoryStorage(),
      processPhoto: async (file) =>
        photoDraftFromResult(file, { type: "image/png", data: PNG_BASE64 }),
      agent: agentFixture(commands, { source: source.source }),
      now: () => NOW
    });
    await settle();

    const input = root.root.findByProps({ "data-testid": "m1-attachment-input" });
    await act(async () => {
      await input.props.onChange({
        target: {
          files: [new File([new Uint8Array(8)], "invoice.png", { type: "image/png" })],
          value: ""
        }
      });
    });
    await submit(root, "What is this?");
    await settle();

    expect(calls.prompt).toHaveLength(1);
    expect(calls.prompt[0]?.images).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }]);
    const conversationId = calls.prompt[0]?.conversationId ?? "";

    await act(async () => {
      source.emit("agent://error", {
        conversationId,
        sessionId: AGENT_START.sessionId,
        code: "agent-run-failed",
        message: "pi exited with status 1"
      });
    });
    await settle();

    await act(async () => {
      hostButton(root, "Try again")?.props.onClick();
    });
    await settle();

    expect(calls.prompt).toHaveLength(2);
    expect(calls.prompt[1]?.images).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }]);
    root.unmount();
  });
});

/** The same fixture with another digest and verification time. */
function reportWithDigest(digest: string, verifiedAt?: string): VerificationReport {
  const json = fixtureReport.toJSON();
  return {
    ...fixtureReport,
    toJSON: () => ({
      ...json,
      ...(verifiedAt === undefined
        ? {}
        : { metadata: { ...json.metadata, verified_at: verifiedAt } }),
      verified_facts: { ...json.verified_facts, code_digest: digest }
    })
  } as unknown as VerificationReport;
}

/** An SSE body the real stream parser accepts. */
function fixtureSse(text: string): Response {
  const body = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    "data: [DONE]\n\n"
  ];
  return new Response(body.join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" }
  });
}

const fixtureStream: typeof streamM1Chat = async (_client, _context, model, options) => {
  options?.onRequestStarted?.();
  options?.onDelta?.("Fixture ");
  options?.onDelta?.("reply");
  return { text: "Fixture reply", model };
};

function entitlementToken(_entitled: boolean, marker = "user-1"): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: marker,
    scope: "chat"
  })}.c2lnbmF0dXJl`;
}

function signedInAuth(overrides: Partial<AuthPort> = {}): AuthPort {
  return {
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => entitlementToken(true),
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {},
    ...overrides
  };
}

const ACCOUNT_IDS = new Map([
  ["a@example.test", "user-a"],
  ["b@example.test", "user-b"]
]);

function accountAuth(initial: string | null): AuthPort {
  let current = initial;

  return {
    getSession: async () => (current === null ? null : { userId: current, entitled: true }),
    mintToken: async () => {
      if (current === null) throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD", 401);
      return entitlementToken(true, current);
    },
    signIn: async (input) => {
      const id = ACCOUNT_IDS.get(input.email);
      if (id === undefined) throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD", 401);
      current = id;
    },
    signUp: async (input) => {
      const id = ACCOUNT_IDS.get(input.email);
      if (id === undefined) throw new AuthFailure("USER_ALREADY_EXISTS", 409);
      current = id;
      return { sessionCreated: true };
    },
    sendVerificationEmail: async () => {},
    signOut: async () => {
      current = null;
    }
  };
}

beforeEach(() => {
  clearToken();
  pendingReferralCode.clear();
});

class MemoryStorage implements ConversationStorage {
  private readonly values = new Map<string, string>();
  failReads = false;
  failWrites = false;
  failRemoves = false;
  setCalls = 0;

  getItem(key: string): string | null {
    if (this.failReads) throw new Error("storage read failed");
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    if (this.failWrites) throw new Error("quota exceeded");
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    if (this.failRemoves) throw new Error("storage remove failed");
    this.values.delete(key);
  }

  snapshot(): string {
    return [...this.values.values()].join("\n");
  }
}

/**
 * Installs one model preference for the run and restores the previous
 * `localStorage`. Bun has no `localStorage` in this suite by default, so a test
 * that exercises the startup read has to provide one. The map is handed to the
 * run so the test can assert what was written back.
 */
async function withModelPreference<Result>(
  modelId: string,
  run: (values: Map<string, string>) => Promise<Result>
): Promise<Result> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>([
    [M1_MODEL_STORAGE_KEY, JSON.stringify({ version: M1_MODEL_STORAGE_VERSION, modelId })]
  ]);

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      }
    }
  });

  try {
    return await run(values);
  } finally {
    if (descriptor === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", descriptor);
    }
  }
}

function isStreamWord(instance: ReactTestInstance): boolean {
  return (
    typeof instance.props.className === "string" &&
    instance.props.className.split(/\s+/).includes("m1-stream-word")
  );
}

function visibleText(instance: ReactTestInstance): string {
  const pieces = instance.children.map((child) =>
    typeof child === "string" ? child : visibleText(child)
  );
  // Streamed words are inline spans around the same text nodes that used to
  // sit directly in the paragraph; do not turn them into extra word gaps.
  if (instance.children.some((child) => typeof child !== "string" && isStreamWord(child))) {
    return pieces.join("");
  }
  return pieces.join(" ");
}

function text(tree: ReactTestRenderer): string {
  return visibleText(tree.root).replace(/\s+([.,!?])/g, "$1");
}

/** Security details live behind the account menu now that the composer has no seal. */
async function openSecurityDetails(tree: ReactTestRenderer): Promise<void> {
  await act(async () => {
    button(tree, "Account and settings")?.props.onClick();
    await Promise.resolve();
  });
  await act(async () => {
    button(tree, "Security details")?.props.onClick();
    await Promise.resolve();
  });
}

function source(file: string): string {
  return readFileSync(new URL(file, import.meta.url), "utf8");
}

function button(tree: ReactTestRenderer, label: string) {
  return tree.root
    .findAllByType("button")
    .find(
      (node) =>
        node.props["aria-label"] === label ||
        visibleText(node).replace(/\s+/g, " ").trim() === label
    );
}

function rows(tree: ReactTestRenderer): ReactTestInstance[] {
  return tree.root.findAllByProps({ "data-testid": "m1-sidebar-row" });
}

type FocusNode = { disabled: boolean; focus: () => void };

/**
 * react-test-renderer has no DOM, so a confirmation's refs are explicit mocks.
 * One node per control: `focus()` records itself as the active element, and
 * `disabled` mirrors the prop the Tab trap reads. The clear-all region is a
 * div rather than a button, so it is matched by its test id.
 */
function focusNodes(focused: string[], active: { current: FocusNode | null }) {
  const nodes = new Map<string, FocusNode>();

  function nodeFor(key: string, disabled: boolean): FocusNode {
    const existing = nodes.get(key);
    if (existing) {
      existing.disabled = disabled;
      return existing;
    }
    const node: FocusNode = {
      disabled,
      focus: () => {
        active.current = node;
        focused.push(key);
      }
    };
    nodes.set(key, node);
    return node;
  }

  function createNodeMock(element: ReactElement): FocusNode | null {
    const props = element.props as Record<string, unknown>;
    const testId = props["data-testid"];
    const label = props["aria-label"];
    const key = typeof testId === "string" ? testId : typeof label === "string" ? label : null;
    if (key === null) return null;
    if (element.type !== "button" && testId !== "m1-clear-all") return null;
    return nodeFor(key, props.disabled === true);
  }

  return { createNodeMock, nodeFor };
}

function activeRowTitle(tree: ReactTestRenderer): string {
  const active = rows(tree).find((node) => node.props["aria-current"] === "true");
  return active ? visibleText(active).trim() : "";
}

async function selectSettingsTab(
  tree: ReactTestRenderer,
  tab: "appearance" | "instructions" | "memory" | "data" | "devices" | "permissions" | "trust"
): Promise<void> {
  await act(async () => {
    tree.root.findByProps({ "data-testid": `m1-settings-tab-${tab}` }).props.onClick();
  });
}

async function openSettings(
  tree: ReactTestRenderer,
  tab:
    | "appearance"
    | "instructions"
    | "memory"
    | "data"
    | "devices"
    | "permissions"
    | "trust" = "appearance"
): Promise<void> {
  await act(async () => {
    button(tree, "Account and settings")?.props.onClick();
  });
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-account-menu-settings" }).props.onClick();
  });
  if (tab !== "appearance") await selectSettingsTab(tree, tab);
}

async function signOut(tree: ReactTestRenderer): Promise<void> {
  // Sign out lives in the account menu; Settings has no account tab.
  await act(async () => {
    button(tree, "Account and settings")?.props.onClick();
  });
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-account-menu-signout" }).props.onClick();
  });
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-account-signout-confirm-button" }).props.onClick();
    await Promise.resolve();
  });
  await settle();
}

async function openRowActions(tree: ReactTestRenderer, title: string): Promise<void> {
  await act(async () => {
    button(tree, `Thread actions for ${title}`)?.props.onClick();
  });
}

async function deleteConversation(tree: ReactTestRenderer, title: string): Promise<void> {
  await openRowActions(tree, title);
  await act(async () => {
    button(tree, `Delete ${title}`)?.props.onClick();
  });
  expect(text(tree)).toContain("Delete this thread? An encrypted copy stays on our servers.");
  await act(async () => {
    button(tree, "Confirm delete thread")?.props.onClick();
  });
  await settle();
}

async function clearLocalData(tree: ReactTestRenderer): Promise<void> {
  await openSettings(tree, "data");
  const clear = button(tree, "Clear local data");
  expect(clear).toBeDefined();
  await act(async () => {
    clear?.props.onClick();
  });
  expect(text(tree)).toContain("Clear current and set-aside local data?");
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-clear-all-confirm-button" }).props.onClick();
    await Promise.resolve();
  });
  await settle();
  // The page stays open after clearing; go back so the caller keeps working
  // on the surface it was on.
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-settings-nav-back" }).props.onClick();
  });
  await settle();
}

function messageLog(tree: ReactTestRenderer): string {
  return visibleText(tree.root.findByProps({ "data-testid": "m1-message-log" }));
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Every rendered reply in the log, stored or live: both mark `data-m1-turn`. */
function assistantTurns(tree: ReactTestRenderer): ReactTestInstance[] {
  return tree.root.findAll(
    (node) => (node.props as Record<string, unknown>)["data-m1-turn"] === "assistant"
  );
}

/**
 * Installs one thinking preference for the run, beside an optional model
 * preference, and restores the previous `localStorage`. Same rule as
 * `withModelPreference`: the suite has no `localStorage` unless a test makes
 * one, because the startup read must be exercised deliberately.
 */
async function withThinkingPreference<Result>(
  choice: string,
  run: () => Promise<Result>
): Promise<Result> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>([
    [M1_THINKING_STORAGE_KEY, JSON.stringify({ version: M1_THINKING_STORAGE_VERSION, choice })]
  ]);

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      }
    }
  });

  try {
    return await run();
  } finally {
    if (descriptor === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", descriptor);
    }
  }
}

const TEST_MODEL_POLICY = [
  { id: "gpt-oss-120b", name: "GPT-OSS 120B", minPlan: "free" as const },
  { id: "deepseek-v4-1-flash", name: "DeepSeek V4.1 Flash", minPlan: "pro" as const },
  { id: "gemma4-31b", name: "Gemma 4", minPlan: "pro" as const },
  { id: "inkling-2-small", name: "Inkling 2", minPlan: "pro" as const },
  { id: "kimi-k3-1-pro", name: "Kimi K3.1 Pro", minPlan: "max" as const },
  { id: "glm-5-3", name: "GLM 5.3", minPlan: "max" as const }
];

function modelPolicyBilling(
  plan: "free" | "pro" | "max" | "ultra" = "pro",
  extra: readonly {
    readonly id: string;
    readonly name: string;
    readonly minPlan: "free" | "pro" | "max";
  }[] = []
): BillingPort {
  const modelPolicy = [...TEST_MODEL_POLICY, ...extra];
  const overview =
    plan === "free"
      ? chatOverview({ modelPolicy })
      : chatOverview({
          plan,
          billedPlan: plan,
          entitlementSource: "paid",
          subscription: chatSubscription({ plan }),
          components: [{ source: "paid", plan, state: "normal", resetsAt: CHAT_TRIAL_END }],
          modelPolicy
        });
  return offerBilling(overview);
}

async function render(props: Parameters<typeof M1Chat>[0]): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<M1Chat auth={signedInAuth()} {...props} />);
  });
  return root;
}

/** The same tree, with host refs replaced by the mocks a focus check needs. */
async function renderWithFocus(
  props: Parameters<typeof M1Chat>[0],
  nodes: ReturnType<typeof focusNodes>
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<M1Chat auth={signedInAuth()} {...props} />, {
      createNodeMock: nodes.createNodeMock
    });
  });
  return root;
}

async function submit(tree: ReactTestRenderer, prompt: string): Promise<void> {
  const textarea = tree.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: prompt } });
  });

  const form = tree.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
}

/** Types into the composer without sending, the way a half-written message is. */
async function typeInto(tree: ReactTestRenderer, text: string): Promise<void> {
  const textarea = tree.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: text } });
  });
}

/**
 * A pointer press/move/release as the quote gesture reads it: a touch that
 * starts on the turn and travels `dx` right. `target` stands in for the turn
 * root, whose `[data-quote-text]` carries the message being quoted.
 */
function pullPointer(dx: number, quoteText: string): ReactPointerEvent<HTMLElement> {
  return {
    pointerId: 1,
    pointerType: "touch",
    button: 0,
    clientX: dx,
    clientY: 0,
    cancelable: true,
    target: {
      closest: (selector: string) =>
        selector === "[data-quote-text]" ? { getAttribute: () => quoteText } : null
    },
    currentTarget: {
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
      hasPointerCapture: () => true
    },
    preventDefault: () => {}
  } as unknown as ReactPointerEvent<HTMLElement>;
}

/** Pulls one turn 80px right, past the commit point. */
function pullTurn(turn: ReactTestInstance): void {
  const quoteText = turn.props["data-quote-text"] as string;
  act(() => turn.props.onPointerDown(pullPointer(0, quoteText)));
  act(() => turn.props.onPointerMove(pullPointer(80, quoteText)));
  act(() => turn.props.onPointerUp(pullPointer(80, quoteText)));
}

function draftValue(tree: ReactTestRenderer): string {
  return tree.root.findByType("textarea").props.value as string;
}

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/**
 * A closing surface holds its last frame for one exit step before it unmounts
 * (`duration-180` for a sheet, `duration-120` for the palette). A test that
 * expects it gone has to let the exit finish first.
 */
const SURFACE_EXIT_MS = 200;

async function fill(tree: ReactTestRenderer, id: string, value: string): Promise<void> {
  const input = tree.root.findAllByType("input").find((node) => node.props.id === id);
  if (!input) throw new Error(`input ${id} was not found`);
  await act(async () => {
    input.props.onChange({ target: { value } });
  });
}

async function submitAuth(tree: ReactTestRenderer): Promise<void> {
  const form = tree.root.findByProps({ "data-testid": "m1-auth-form" });
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await settle();
}

/** The gate is two questions now: address, then the password it belongs to. */
async function signInWithEmail(
  tree: ReactTestRenderer,
  email: string,
  password = "a-long-enough-password"
): Promise<void> {
  await fill(tree, "m1-auth-email", email);
  await submitAuth(tree);
  await fill(tree, "m1-auth-password", password);
  await submitAuth(tree);
}

/** Reaches the create question through the offered action after a rejection. */
async function openCreate(tree: ReactTestRenderer, email = "person@example.test"): Promise<void> {
  await fill(tree, "m1-auth-email", email);
  await submitAuth(tree);
  await fill(tree, "m1-auth-password", "a-long-enough-password");
  await submitAuth(tree);
  await act(async () => {
    authButton(tree, "Create an account instead")?.props.onClick();
  });
  await settle();
}

function authButton(tree: ReactTestRenderer, label: string) {
  return tree.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function storedConversation(prompt: string): Conversation {
  return newConversation("gpt-oss-120b", prompt);
}

function recordAt(id: string, activity: string, text = id): ConversationRecord {
  return {
    id,
    title: id,
    model: "gpt-oss-120b",
    createdAt: activity,
    messages: [
      {
        id: `${id}-user`,
        conversationId: id,
        role: "user",
        text,
        createdAt: activity,
        deviceId: "device",
        status: "complete"
      },
      {
        id: `${id}-assistant`,
        conversationId: id,
        role: "assistant",
        text: `reply to ${text}`,
        createdAt: new Date(Date.parse(activity) + 1).toISOString(),
        deviceId: "device",
        status: "complete"
      }
    ]
  };
}

/** A stored conversation whose last turn is a prompt nothing answered. */
function recordUnanswered(id: string, text: string): ConversationRecord {
  return {
    id,
    title: id,
    model: "gpt-oss-120b",
    createdAt: localIso(0),
    messages: [
      {
        id: `${id}-user`,
        conversationId: id,
        role: "user",
        text,
        createdAt: localIso(0),
        deviceId: "device",
        status: "complete"
      }
    ]
  };
}

function recordWithDays(id: string, title: string, days: readonly string[]): ConversationRecord {
  return {
    id,
    title,
    model: "gpt-oss-120b",
    createdAt: days[0] ?? new Date().toISOString(),
    messages: days.flatMap((day, index) => [
      {
        id: `${id}-user-${index}`,
        conversationId: id,
        role: "user" as const,
        text: `${title} user ${index}`,
        createdAt: day,
        deviceId: "device",
        status: "complete" as const
      },
      {
        id: `${id}-assistant-${index}`,
        conversationId: id,
        role: "assistant" as const,
        text: `${title} reply ${index}`,
        createdAt: new Date(Date.parse(day) + 1_000).toISOString(),
        deviceId: "device",
        status: "complete" as const
      }
    ])
  };
}

test("renders the verified streaming state and unlocks the composer", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  const rendered = text(root);
  expect(rendered).toContain(M1_START_COPY.hero);
  const textarea = root.root.findByType("textarea");
  expect(textarea.props.placeholder).toBe("Message Cottage");
  expect(textarea.props["aria-label"]).toBe("Message Cottage");
  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(rendered).toContain("GPT-OSS 120B");
  expect(rendered).not.toContain("Sealed to the verified enclave");
  expect(rendered).not.toContain("How it works");
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(root.root.findAllByType("form")).toHaveLength(1);
  // The message field is the only form control on the sheet; there is no
  // reply-length select beside it.
  expect(root.root.findAllByType("select")).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar" })).toHaveLength(1);
  expect(rendered).not.toContain("Code digest");
  expect(rendered).not.toContain("Router host");
  expect(rendered).not.toContain("Verification steps");
  expect(
    root.root.findAll((node) => {
      const className = node.props.className;
      return (
        typeof className === "string" &&
        className.includes("border") &&
        className.includes("bg-card")
      );
    })
  ).toHaveLength(0);
  root.unmount();
});

test("the start sheet carries the hero and composer", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: new MemoryStorage(),
    conversationStorage: new MemoryStorage(),
    now: () => NOW
  });

  const labels = text(root).replace(/\s+/g, " ").trim();
  expect(labels).toContain(M1_START_COPY.hero);
  expect(labels).not.toContain("Explain an idea");
  expect(labels).not.toContain("Compare options");
  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);

  const main = root.root.findByType("main");
  expect(visibleText(main)).not.toContain("No recent chats.");

  const h1 = root.root.findByType("h1");
  expect(
    visibleText(h1)
      .replace(/\s+([.,!?])/g, "$1")
      .trim()
  ).toBe(M1_START_COPY.hero);
  expect(h1.props.className).toContain("text-m1-ink");
  expect(h1.props.className).not.toContain("brand-gradient-text");
  expect(
    root.root.findAll((node) => {
      const className = node.props.className;
      return typeof className === "string" && className.includes("brand-gradient-text");
    })
  ).toHaveLength(0);

  const sheet = root.root.findByProps({ "data-testid": "m1-start-sheet" });
  expect(sheet.props.className).toContain("items-center");
  expect(sheet.props.className).toContain("gap-4");
  expect(sheet.props.className).not.toContain("translate");
  // The composer is docked below the sheet, in the same bottom stack the thread
  // uses. The dock is shared; the field inside it is not identical yet — the
  // start variant's field sits 16px lower, and that offset belongs to the
  // composer surface.
  expect(sheet.findAllByProps({ "data-testid": "m1-composer" })).toHaveLength(0);

  const composer = root.root.findByProps({ "data-testid": "m1-composer" });
  expect(composer.props["data-variant"]).toBe("start");
  expect(root.root.findByType("textarea").props.placeholder).toBe("Message Cottage");
  expect(root.root.findAllByProps({ "data-testid": "m1-recent-conversation" })).toHaveLength(0);

  // The start sheet carries one quiet control line, not a separate colophon.
  expect(root.root.findAllByProps({ "data-testid": "m1-colophon" })).toHaveLength(0);
  const picker = root.root.findByProps({ "data-testid": "m1-model-picker-trigger" });
  expect(picker.props["aria-label"]).toContain("GPT-OSS 120B");

  // Security details still reach the account menu; the composer stays bare.
  expect(button(root, "Details")).toBeUndefined();

  const gear = button(root, "Account and settings");
  expect(gear).toBeDefined();
  // The footer opens the account menu; Settings is one of its destinations.
  expect(gear?.props["aria-haspopup"]).toBe("menu");
  expect(gear?.props["aria-expanded"]).toBe(false);

  const send = button(root, "Send message");
  expect(send?.props.disabled).toBe(true);
  expect(send?.props.className).toContain("bg-m1-disabled");

  root.unmount();
});

test("the start sheet offers no starter shortcuts", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-starter" })).toHaveLength(0);
  expect(text(root)).toContain(M1_START_COPY.hero);
  expect(root.root.findByType("textarea").props.placeholder).toBe("Message Cottage");
  expect(button(root, "Send message")?.props.disabled).toBe(true);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(0);
  root.unmount();
});

test("the start sheet no longer offers a recent conversation", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordAt("newer", localIso(0)),
    recordAt("older", localIso(3))
  ]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  expect(activeRowTitle(root)).toBe("newer");

  await act(async () => {
    button(root, "New thread")?.props.onClick();
  });

  // The rail already lists the conversation; a second row on the sheet would
  // duplicate it.
  expect(root.root.findAllByProps({ "data-testid": "m1-recent-conversation" })).toHaveLength(0);
  root.unmount();
});

test("clicking the sidebar wordmark returns to the new thread page", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordAt("newer", localIso(0)),
    recordAt("older", localIso(3))
  ]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  expect(activeRowTitle(root)).toBe("newer");

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-sidebar-wordmark" }).props.onClick();
  });
  await settle();

  expect(activeRowTitle(root)).toBe("");
  expect(root.root.findByProps({ "data-testid": "m1-new-chat" }).props["aria-current"]).toBe(
    "page"
  );
  expect(text(root)).toContain(M1_START_COPY.hero);
  expect(root.root.findByType("textarea").props.placeholder).toBe("Message Cottage");
  root.unmount();
});

test("assistant replies render Markdown instead of raw text", async () => {
  const markdown = "**Bold answer**\n\n- one\n- two\n\nUse `code` here.";
  const root = await render({
    connect: async () => connection,
    streamChat: async (_client, _context, model, options) => {
      options?.onRequestStarted?.();
      options?.onDelta?.(markdown);
      return { text: markdown, model };
    },
    storage: null,
    conversationStorage: null
  });

  await submit(root, "format-this");
  await settle();

  const log = root.root.findByProps({ "data-testid": "m1-message-log" });
  expect(log.findAllByType("strong").length).toBeGreaterThan(0);
  expect(log.findAllByType("ul").length).toBeGreaterThan(0);
  expect(log.findAllByType("li")).toHaveLength(2);
  expect(log.findAllByType("code").length).toBeGreaterThan(0);
  expect(messageLog(root)).toContain("Bold answer");
  expect(messageLog(root)).not.toContain("**Bold answer**");
  root.unmount();
});

test("renders a date divider before the first turn and when the day changes", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordWithDays("two-days", "Two days", [localIso(1), localIso(0)])
  ]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  const dividers = root.root.findAllByProps({ "data-testid": "m1-day-divider" });
  expect(dividers).toHaveLength(2);
  expect(dividers[0]?.props.role).toBe("separator");
  expect(dividers.map((divider) => divider.props["aria-label"])).toEqual([
    "Messages from Yesterday",
    "Messages from Today"
  ]);
  expect(messageLog(root)).toContain("Two days user 0");
  expect(messageLog(root)).toContain("Two days reply 1");
  root.unmount();
});

test("exchanges and days own the vertical rhythm, not the turns", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordWithDays("two-days", "Two days", [localIso(1), localIso(0)])
  ]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  // Two days, one prompt and one reply each: two exchanges of two turns.
  const exchanges = root.root.findAll((node) => node.props["data-m1-exchange"] !== undefined);
  expect(exchanges).toHaveLength(2);
  for (const exchange of exchanges) {
    expect(exchange.props.className).toContain("flex flex-col gap-4");
    expect(exchange.findAll((node) => node.props["data-m1-turn"] !== undefined)).toHaveLength(2);
  }

  // The day's stack is the element that carries the 32px between exchanges. It
  // starts after the folio, whose own padding is the day boundary.
  const days = root.root.findAll((node) => node.props["data-m1-day-stack"] !== undefined);
  expect(days).toHaveLength(2);
  for (const day of days) {
    expect(day.props.className).toContain("flex flex-col gap-8");
  }

  // A turn adds no spacing of its own, so no margin has to be cancelled at the
  // first position of a day.
  for (const turn of root.root.findAll((node) => node.props["data-m1-turn"] !== undefined)) {
    expect(turn.props.className).not.toMatch(/(?:^|\s)-?(?:m[tbyse]|space-[xy])-/);
    expect(turn.props.className).not.toContain("first:");
  }

  root.unmount();
});

test("two replies in a row are two exchanges", () => {
  const turn = (role: "user" | "assistant", id: string): Message => ({
    id,
    conversationId: "grouping",
    role,
    text: id,
    createdAt: NOW.toISOString(),
    deviceId: "device",
    status: "complete"
  });
  const ids = (messages: readonly Message[]): string[][] =>
    groupIntoExchanges(messages).map((exchange) => exchange.map((message) => message.id));

  // A prompt and one reply is the ordinary exchange.
  expect(ids([turn("user", "u1"), turn("assistant", "a1")])).toEqual([["u1", "a1"]]);
  expect(ids([turn("user", "u1"), turn("assistant", "a1"), turn("user", "u2")])).toEqual([
    ["u1", "a1"],
    ["u2"]
  ]);
  // Two replies never share an exchange: the second opens its own, whether or
  // not the first one had a prompt.
  expect(ids([turn("user", "u1"), turn("assistant", "a1"), turn("assistant", "a2")])).toEqual([
    ["u1", "a1"],
    ["a2"]
  ]);
  expect(ids([turn("assistant", "a1"), turn("assistant", "a2")])).toEqual([["a1"], ["a2"]]);
  // An orphan reply is an exchange of its own, and an empty day stays empty.
  expect(ids([turn("assistant", "a1"), turn("user", "u1")])).toEqual([["a1"], ["u1"]]);
  expect(ids([])).toEqual([]);
});

test("the newest reply keeps its action row in flow so the composer stays clear", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordWithDays("two-days", "Two days", [localIso(1), localIso(0)])
  ]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  const turns = root.root.findAll((node) => node.props["data-m1-turn"] !== undefined);
  const replies = turns.filter((turn) => turn.props["data-m1-turn"] === "assistant");
  expect(replies.length).toBeGreaterThan(1);

  const actionsOf = (turn: ReactTestInstance): ReactTestInstance =>
    turn.find((node) => node.type === "div" && node.props["data-testid"] === "m1-message-actions");
  const hostClassName = (instance: ReactTestInstance | null): string => {
    let node = instance;
    while (node !== null && typeof node.type !== "string") node = node.parent;
    return (node?.props.className as string | undefined) ?? "";
  };

  // The live edge is the one row a reader can act on without looking for it:
  // it stays in flow and painted, so it clears the composer instead of being
  // painted under the sheet. Older replies keep the reveal gesture.
  const newest = replies[replies.length - 1]!;
  expect(actionsOf(newest).props.className).not.toContain("absolute");
  expect(hostClassName(actionsOf(newest).parent)).not.toContain("absolute");
  expect(newest.props["data-revealed"]).toBe("true");

  for (const older of replies.slice(0, -1)) {
    expect(actionsOf(older).props.className).toContain("absolute");
    expect(older.props["data-revealed"]).toBeUndefined();
  }

  root.unmount();
});

test("the shell shows the checking state while attestation runs", async () => {
  const root = await render({
    connect: () => new Promise<M1Connection>(() => {}),
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(text(root)).toContain("Checking security");
  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(root.root.findByType("textarea").props.disabled).toBe(true);
  expect(visibleText(root.root)).not.toContain("Encrypted");
  root.unmount();
});

test("streaming starts with three quiet dots and streams tokens without a cursor", async () => {
  let emit!: (text: string) => void;
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model, options) =>
    new Promise((resolve) => {
      emit = (delta) => options?.onDelta?.(delta);
      finish = () => resolve({ text: "Hello", model });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "stream-please");

  const response = root.root.findByProps({ "aria-label": "Cottage is thinking" });
  expect(response.props.role).toBe("status");
  expect(
    response.findAll((node) => {
      const className = node.props.className;
      return typeof className === "string" && className.includes("m1-thinking-dot");
    })
  ).toHaveLength(3);

  await act(async () => {
    emit("Hel");
  });
  // The live turn repaints on the next frame at most, not per token.
  await settle(60);

  expect(messageLog(root)).toContain("Hel");
  expect(
    root.root.findAll((node) => {
      const className = node.props.className;
      return typeof className === "string" && className.includes("m1-caret");
    })
  ).toHaveLength(0);

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  // The missing suffix still reveals on the pacer before the turn commits.
  await settle(100);

  expect(messageLog(root)).toContain("Hello");
  expect(root.root.findAllByProps({ "aria-label": "Cottage is thinking" })).toHaveLength(0);
  root.unmount();
});

test("a newly sent bubble plays the enter reveal, then settles", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "fresh-bubble");
  await settle(10);
  const bubbles = () =>
    root.root
      .findAllByProps({ "data-m1-bubble": true })
      .map((node) => String(node.props.className));
  expect(bubbles().some((className) => className.includes("m1-enter"))).toBe(true);

  await settle(400);
  expect(bubbles().some((className) => className.includes("m1-enter"))).toBe(false);
  root.unmount();
});

test("the live reply renders Markdown while it streams", async () => {
  let emit!: (text: string) => void;
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model, options) =>
    new Promise((resolve) => {
      emit = (delta) => options?.onDelta?.(delta);
      finish = () => resolve({ text: "**Bold** and `code`", model });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "markdown-live");
  await act(async () => {
    emit("**Bold** and `code`");
  });
  await settle(600);

  const log = root.root.findByProps({ "data-testid": "m1-message-log" });
  expect(log.findAllByType("strong").length).toBeGreaterThan(0);
  expect(log.findAllByType("code").length).toBeGreaterThan(0);
  expect(messageLog(root)).toContain("Bold");
  expect(messageLog(root)).not.toContain("**Bold**");
  expect(
    root.root.findAll((node) => {
      const className = node.props.className;
      return typeof className === "string" && className.includes("m1-caret");
    })
  ).toHaveLength(0);

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();

  // The committed turn renders through the same pipeline, so the text does not
  // reflow from source at completion.
  expect(messageLog(root)).toContain("Bold");
  expect(messageLog(root)).not.toContain("**Bold**");
  expect(
    root.root.findAll((node) => {
      const className = node.props.className;
      return typeof className === "string" && className.includes("m1-caret");
    })
  ).toHaveLength(0);
  root.unmount();
});

test("the live reply reveals received text at a steady pace, then settles on the full reply", async () => {
  const reply =
    "One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty.";
  let emit!: (text: string) => void;
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model, options) =>
    new Promise((resolve) => {
      emit = (delta) => options?.onDelta?.(delta);
      finish = () => resolve({ text: reply, model });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "pace-this");
  await act(async () => {
    emit(reply);
  });
  await settle(60);

  const live = root.root.findByProps({ "data-testid": "m1-streaming-turn" });
  const first = visibleText(live).trim();
  expect(first.length).toBeGreaterThan(0);
  expect(first.length).toBeLessThan(reply.length);
  expect(reply.startsWith(first)).toBe(true);

  await settle(1200);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-streaming-turn" }))).toContain(
    reply
  );

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();
  expect(messageLog(root)).toContain(reply);
  root.unmount();
});

test("a whitespace-only first delta keeps the pending line instead of an empty live turn", async () => {
  let emit!: (text: string) => void;
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model, options) =>
    new Promise((resolve) => {
      emit = (delta) => options?.onDelta?.(delta);
      finish = () => resolve({ text: "Hi", model });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "whitespace-first");
  await settle(60);
  expect(root.root.findAllByProps({ "aria-label": "Cottage is thinking" })).toHaveLength(1);

  await act(async () => {
    emit("   ");
  });
  await settle(60);
  // Whitespace has nothing to show: the pending dots stay and the live turn
  // does not mount an invisible empty reply.
  expect(root.root.findAllByProps({ "aria-label": "Cottage is thinking" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);

  await act(async () => {
    emit("Hi");
  });
  await settle(60);
  expect(root.root.findAllByProps({ "aria-label": "Cottage is thinking" })).toHaveLength(0);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-streaming-turn" }))).toContain(
    "Hi"
  );

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();
  root.unmount();
});

test("reduced motion shows the whole streamed reply on the first repaint", async () => {
  const reply =
    "One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen.";
  let emit!: (text: string) => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise(() => {
      emit = (delta) => options?.onDelta?.(delta);
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "reduced-motion");
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    matchMedia: (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" })
  };
  try {
    await act(async () => {
      emit(reply);
    });
    await settle(60);
    expect(visibleText(root.root.findByProps({ "data-testid": "m1-streaming-turn" }))).toContain(
      reply
    );
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    root.unmount();
  }
});

test("reasoning streams into a folded block before the answer", async () => {
  let think!: (text: string) => void;
  let emit!: (text: string) => void;
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model, options) =>
    new Promise((resolve) => {
      think = (delta) => options?.onReasoningDelta?.(delta);
      emit = (delta) => options?.onDelta?.(delta);
      finish = () => resolve({ text: "Answer.", model });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "thinking-live");
  await act(async () => {
    think("Plan the answer.");
  });
  await settle(60);

  // The reasoning takes the live turn over from the pending line, collapsed.
  const liveToggle = root.root.findByProps({ "data-testid": "m1-thinking-toggle" });
  expect(liveToggle.props["aria-expanded"]).toBe(false);
  expect(root.root.findAllByProps({ className: "thinking-shimmer" }).length).toBeGreaterThan(0);

  await act(async () => {
    emit("Answer.");
  });
  await settle(160);
  expect(messageLog(root)).toContain("Answer.");

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();

  // The stored turn keeps the reasoning, and it is still folded.
  const storedToggle = root.root.findByProps({ "data-testid": "m1-thinking-toggle" });
  expect(storedToggle.props["aria-expanded"]).toBe(false);
  expect(root.root.findAllByProps({ className: "thinking-shimmer" })).toHaveLength(0);
  expect(messageLog(root)).toContain("Thought for 1 seconds");
  root.unmount();
});

test("Escape stops an in-flight send", async () => {
  let aborted = false;
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const fail = () => {
        aborted = true;
        reject(new ChatFailure("aborted", "stopped"));
      };
      if (options?.signal?.aborted) {
        fail();
        return;
      }
      options?.signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "escape-this");

  const textarea = root.root.findByType("textarea");
  await act(async () => {
    textarea.props.onKeyDown({
      key: "Escape",
      shiftKey: false,
      preventDefault() {},
      nativeEvent: { isComposing: false }
    });
    await Promise.resolve();
  });
  await settle();

  expect(aborted).toBe(true);
  expect(text(root)).toContain("Stopped");
  expect(text(root)).toContain("escape-this");
  root.unmount();
});

test("the transcript is a polite log", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "log-this");
  await settle();

  const log = root.root.findByProps({ "data-testid": "m1-message-log" });
  expect(log.props.role).toBe("log");
  expect(log.props["aria-live"]).toBe("polite");
  expect(log.props["aria-relevant"]).toBe("additions");
  root.unmount();
});

test("completed turns copy their raw text and report a clipboard failure", async () => {
  const writes: string[] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    writeText: async (value) => {
      if (value === "Fixture reply") throw new Error("blocked");
      writes.push(value);
    }
  });

  await submit(root, "copy-me");
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(2);

  // The control is reachable from the real transcript, and the chat owns one
  // live region rather than one per turn.
  expect(
    root.root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "m1-read-aloud"
    )
  ).toHaveLength(2);
  expect(root.root.findAllByProps({ "data-testid": "m1-read-aloud-announcement" })).toHaveLength(1);

  await act(async () => {
    root.root.findAllByProps({ "data-testid": "m1-copy-message" })[0]?.props.onClick();
    await Promise.resolve();
  });
  expect(writes).toEqual(["copy-me"]);
  expect(text(root)).toContain("Copied");

  await act(async () => {
    root.root.findAllByProps({ "data-testid": "m1-copy-message" })[1]?.props.onClick();
    await Promise.resolve();
  });
  expect(text(root)).toContain("Couldn't copy");
  root.unmount();
});

test("the header copies the title and messages without metadata", async () => {
  const writes: string[] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    writeText: async (value) => {
      writes.push(value);
    }
  });

  await submit(root, "header-copy");
  await settle();

  const copy = button(root, "Copy conversation");
  expect(copy).toBeDefined();
  await act(async () => {
    copy?.props.onClick();
    await Promise.resolve();
  });

  expect(writes[0]).toBe("header-copy\n\nheader-copy\n\nFixture reply");
  expect(writes[0]).not.toContain("gpt-oss-120b");
  expect(text(root)).toContain("Copied");
  root.unmount();
});

test("streaming hides conversation copy and adds no action to the live turn", async () => {
  let emit!: (text: string) => void;
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model, options) =>
    new Promise((resolve) => {
      emit = (delta) => options?.onDelta?.(delta);
      finish = () => resolve({ text: "Hello", model });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "stream-copy");
  expect(button(root, "Copy conversation")).toBeUndefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(1);

  await act(async () => {
    emit("Hel");
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(1);

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();

  expect(button(root, "Copy conversation")).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(2);
  root.unmount();
});

test("a completed conversation carries no colophon", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    now: () => NOW
  });

  await submit(root, "close-the-document");
  await settle();

  // No per-turn metadata: no model, check time or transcript label under the
  // reply. The header and the trust note keep the facts.
  expect(root.root.findAllByProps({ "data-testid": "m1-colophon" })).toHaveLength(0);
  const rendered = text(root);
  expect(rendered).not.toContain("Attested");
  expect(rendered).not.toContain("Transcript");
  root.unmount();
});

test("M1 chat files avoid legacy chat styling and transition-all", () => {
  const files = [
    "M1Chat.tsx",
    "M1Composer.tsx",
    "M1Sidebar.tsx",
    "ModelPicker.tsx",
    "TrustLine.tsx",
    "TrustNote.tsx",
    "TrustReport.tsx",
    "chat/M1ChatHeader.tsx",
    "chat/M1DayDivider.tsx",
    "chat/M1EmptyState.tsx",
    "chat/M1MessageActions.tsx",
    "chat/M1Notice.tsx",
    "chat/M1Turn.tsx",
    "chat/dayDivider.ts",
    "chat/useM1Copy.ts",
    "overlays/M1CommandPalette.tsx",
    "overlays/M1HelpSheet.tsx",
    "settings/M1SettingsPage.tsx",
    "overlays/openSessions.ts",
    "overlays/useM1CommandShortcut.ts",
    "shell/AccountButton.tsx",
    "shell/AccountMenu.tsx",
    "shell/menuFocus.ts",
    "ui/M1Sheet.tsx"
  ];

  for (const file of files) {
    const contents = source(file);
    expect(contents).not.toContain("transition-all");
    expect(contents).not.toContain("@/components/chat");
    expect(contents).not.toContain("ChatComposerSurface");
    expect(contents).not.toContain("CHAT_COMPOSER_TEXTAREA_CLASS");
    expect(contents).not.toContain("brand-gradient-text");
    expect(contents).not.toContain("chat-typography");
    expect(contents).not.toContain("chat-product-label");
    expect(contents).not.toMatch(/\bprose\b/);
  }
});

test("the header keeps one title and no duplicate new-chat action", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "Header title");

  const header = root.root.findByType("header");
  const visible = visibleText(header).replace(/\s+/g, " ").trim();
  expect(visible).toContain("Header title");
  // A local thread needs no target pill; the run target is the default.
  expect(visible).not.toContain("This device");
  expect(visible).not.toContain("New thread");
  // The header shares the transcript's 896px column and reserves the scrollbar
  // gutter, so the title and the first line of text start on one edge.
  expect(header.props.className).toContain("m1-wide:pr-2.5");
  const headerBlock = header.find(
    (node) =>
      typeof node.props.className === "string" && node.props.className.includes("max-w-[896px]")
  );
  expect(headerBlock.props.className).toContain("px-4");
  expect(headerBlock.props.className).toContain("md:px-6");
  const headerRow = headerBlock.find(
    (node) => typeof node.props.className === "string" && node.props.className.includes("h-14")
  );
  expect(headerRow.props.className).toContain("items-center");
  // The rail is visible, so the header must not duplicate New chat; the only
  // header action is Copy conversation.
  const headerButtons = header.findAllByType("button");
  expect(headerButtons).toHaveLength(2);
  const headerLabels = headerButtons.map((node) => node.props["aria-label"]);
  expect(headerLabels).toContain("More actions");
  expect(headerLabels).toContain("Copy conversation");

  await act(async () => {
    button(root, "Collapse sidebar")?.props.onClick();
  });

  // The rail owns the panel control once the sidebar folds, so the chat is
  // never left without a way back; the header keeps its conversation actions.
  const collapsedHeader = root.root.findByType("header");
  const labels = collapsedHeader.findAllByType("button").map((node) => node.props["aria-label"]);
  expect(labels).not.toContain("Open sidebar");
  expect(labels).toContain("New thread");
  expect(labels).toContain("Copy conversation");

  const collapsedRail = root.root.findByProps({ "data-testid": "m1-sidebar-rail" });
  expect(collapsedRail.findAllByType("button").map((node) => node.props["aria-label"])).toEqual([
    "Search threads and commands",
    "Open sidebar"
  ]);

  await act(async () => {
    button(root, "Open sidebar")?.props.onClick();
  });
  expect(root.root.findByType("header").findAllByType("button")).toHaveLength(2);

  root.unmount();
});

test("the wide layout is a named screen, not an arbitrary media query", () => {
  const config = readFileSync(new URL("../../tailwind.config.cjs", import.meta.url), "utf8");
  expect(config).toContain('"m1-wide": "1200px"');

  for (const file of [
    "M1Chat.tsx",
    "chat/M1ChatHeader.tsx",
    "chat/M1Turn.tsx",
    "chat/M1MessageActions.tsx"
  ]) {
    expect(source(file)).not.toContain("min-width:1200px");
  }
});

test("the transcript and composer keep one reading column", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "Align the composer");

  // The transcript is a 896px column with symmetric gutters; the prose inside
  // it is held to the 600px prose measure.
  const log = root.root.findByProps({ "data-testid": "m1-message-log" });
  const logBlock = log.children[0] as ReactTestInstance;
  expect(logBlock.props.className).toContain("max-w-[896px]");
  expect(logBlock.props.className).toContain("px-4");
  expect(logBlock.props.className).toContain("md:px-6");
  const proseRow = root.root.findAll(
    (node) =>
      typeof node.props.className === "string" && node.props.className.includes("max-w-[644px]")
  )[0];
  expect(proseRow).toBeDefined();
  const proseBlock = root.root.findAll(
    (node) =>
      typeof node.props.className === "string" && node.props.className.includes("markdown-body")
  )[0];
  expect(proseBlock?.props.className).toContain("max-w-[600px]");

  // The composer is its own 768px instrument, centred on the same canvas, so
  // the first send does not move the text to a different edge.
  const composer = root.root.findByProps({ "data-testid": "m1-composer" });
  expect(composer.props.className).toContain("max-w-[768px]");

  root.unmount();
});

test("passes the cache secret to streamChat only when provided", async () => {
  const withSecret: Array<NonNullable<Parameters<typeof streamM1Chat>[3]>> = [];
  const withoutSecret: Array<NonNullable<Parameters<typeof streamM1Chat>[3]>> = [];

  const capture =
    (sink: Array<NonNullable<Parameters<typeof streamM1Chat>[3]>>): typeof streamM1Chat =>
    async (_client, _context, model, options) => {
      options?.onRequestStarted?.();
      sink.push(options ?? {});
      return { text: "cached reply", model };
    };

  const configured = await render({
    connect: async () => connection,
    streamChat: capture(withSecret),
    storage: null,
    conversationStorage: null,
    cacheSecret: { userId: "user-1", secret: "cd".repeat(32) }
  });
  await submit(configured, "cache this turn");
  expect(withSecret).toHaveLength(1);
  expect(withSecret[0]?.cacheSecret).toBe("cd".repeat(32));
  configured.unmount();

  const fallback = await render({
    connect: async () => connection,
    streamChat: capture(withoutSecret),
    storage: null,
    conversationStorage: null
  });
  await submit(fallback, "leave the namespace to the sdk");
  expect(withoutSecret).toHaveLength(1);
  expect(withoutSecret[0] !== undefined && "cacheSecret" in withoutSecret[0]).toBe(false);
  fallback.unmount();
});

test("a new cache secret object replaces the forwarded value across a rerender", async () => {
  const captured: Array<NonNullable<Parameters<typeof streamM1Chat>[3]>> = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    options?.onRequestStarted?.();
    captured.push(options ?? {});
    return { text: "cached reply", model };
  };
  const connect = async () => connection;

  const root = await render({
    connect,
    streamChat,
    storage: null,
    conversationStorage: null,
    cacheSecret: { userId: "user-1", secret: "aa".repeat(32) }
  });
  await submit(root, "first namespace");
  expect(captured[0]?.cacheSecret).toBe("aa".repeat(32));

  await act(async () => {
    root.update(
      <M1Chat
        auth={signedInAuth()}
        connect={connect}
        streamChat={streamChat}
        storage={null}
        conversationStorage={null}
        cacheSecret={{ userId: "user-1", secret: "bb".repeat(32) }}
      />
    );
  });
  await submit(root, "second namespace");

  expect(captured).toHaveLength(2);
  expect(captured[1]?.cacheSecret).toBe("bb".repeat(32));
  root.unmount();
});

test("omits the cache secret when it belongs to a different signed-in user", async () => {
  const captured: Array<NonNullable<Parameters<typeof streamM1Chat>[3]>> = [];
  const root = await render({
    connect: async () => connection,
    streamChat: async (_client, _context, model, options) => {
      options?.onRequestStarted?.();
      captured.push(options ?? {});
      return { text: "cached reply", model };
    },
    storage: null,
    conversationStorage: null,
    cacheSecret: { userId: "user-2", secret: "cc".repeat(32) }
  });

  await submit(root, "another account's namespace");
  expect(captured).toHaveLength(1);
  expect(captured[0] !== undefined && "cacheSecret" in captured[0]).toBe(false);
  root.unmount();
});

test("a failed check keeps the chat and turns sending off", async () => {
  const root = await render({
    connect: async () => {
      throw new Error("attestation fetch failed");
    },
    storage: null,
    conversationStorage: null
  });

  const rendered = text(root);
  expect(rendered).toContain("The server didn't pass the check.");
  expect(rendered).not.toContain("Unverified");
  expect(rendered).toContain(M1_START_COPY.hero);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(button(root, "Try again")).toBeDefined();
  expect(button(root, "Details")).toBeDefined();
  root.unmount();
});

const OTHER_DIGEST = "cd".repeat(32);
const HOST = "inference.tinfoil.sh";
const PIN_TIME = new Date("2026-11-01T00:00:00.000Z");

function storedDigest(storage: MemoryStorage): string | undefined {
  const raw = storage.getItem(trustPinKey(HOST));
  if (raw === null) return undefined;
  return (JSON.parse(raw) as { digest?: string }).digest;
}

test("pins the attested digest on first use and proceeds", async () => {
  const storage = new MemoryStorage();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(JSON.parse(storage.getItem(trustPinKey(HOST)) ?? "{}")).toMatchObject({
    version: 1,
    host: HOST,
    digest: CODE_DIGEST
  });
  root.unmount();
});

test("a matching stored digest proceeds without rewriting the pin", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, CODE_DIGEST, PIN_TIME);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(text(root)).not.toContain("code digest changed");
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(
    (JSON.parse(storage.getItem(trustPinKey(HOST)) ?? "{}") as { acceptedAt?: string }).acceptedAt
  ).toBe(PIN_TIME.toISOString());
  root.unmount();
});

test("a changed code digest blocks sending until it is accepted", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, OTHER_DIGEST, PIN_TIME);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });

  const blocked = text(root);
  expect(blocked).toContain("This server's program changed.");
  expect(blocked).toContain("Saved");
  expect(blocked).toContain("Not now");
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  // The mismatch must not overwrite the accepted digest.
  expect(storedDigest(storage)).toBe(OTHER_DIGEST);

  await act(async () => {
    button(root, "Use the new version")?.props.onClick();
  });
  await act(async () => {
    button(root, "Yes, use it")?.props.onClick();
  });
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(storedDigest(storage)).toBe(CODE_DIGEST);
  expect(root.root.findAllByProps({ "data-testid": "m1-trust-note" })).toHaveLength(0);
  root.unmount();
});

test("a digest mismatch survives a reload and is never auto-accepted", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, OTHER_DIGEST, PIN_TIME);

  const first = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });
  expect(text(first)).toContain("This server's program changed.");
  first.unmount();

  const reloaded = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });
  await settle();

  expect(text(reloaded)).toContain("This server's program changed.");
  expect(reloaded.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(storedDigest(storage)).toBe(OTHER_DIGEST);
  reloaded.unmount();
});

test("a malformed stored digest blocks sending and is not re-pinned", async () => {
  const storage = new MemoryStorage();
  const raw = "{not json";
  storage.setItem(trustPinKey(HOST), raw);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });

  const blocked = text(root);
  expect(blocked).toContain("We can't read the saved fingerprint");
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(storage.getItem(trustPinKey(HOST))).toBe(raw);

  await act(async () => {
    button(root, "Use this fingerprint")?.props.onClick();
  });
  await act(async () => {
    button(root, "Yes, use it")?.props.onClick();
  });
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(storedDigest(storage)).toBe(CODE_DIGEST);
  root.unmount();
});

test("a pin for another host does not block this router", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, "router.example.test", OTHER_DIGEST, PIN_TIME);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(storedDigest(storage)).toBe(CODE_DIGEST);
  expect(
    (JSON.parse(storage.getItem(trustPinKey("router.example.test")) ?? "{}") as { digest?: string })
      .digest
  ).toBe(OTHER_DIGEST);
  root.unmount();
});

test("a send that re-verifies to a different digest blocks instead of sending", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, CODE_DIGEST, PIN_TIME);

  let sent = 0;
  const reverified = reportWithDigest(OTHER_DIGEST);
  const sendingConnection = {
    ...connection,
    client: {
      baseURL: "http://localhost:8080/",
      // The mount verification is `connection.report`; the send verifies again.
      ensureVerified: async () => reverified,
      fetch: async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/v1/models")) {
          return new Response(
            JSON.stringify({
              object: "list",
              data: [{ id: "gpt-oss-120b", type: "chat", context_window: 131_072 }]
            }),
            { status: 200 }
          );
        }
        sent += 1;
        return fixtureSse("should never arrive");
      },
      close: async () => {}
    }
  } as unknown as M1Connection;

  const root = await render({
    connect: async () => sendingConnection,
    streamChat: streamM1Chat,
    storage,
    conversationStorage: null
  });

  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  await submit(root, "do not send");
  await settle();

  const blocked = text(root);
  // The digest block, not the generic attestation failure.
  expect(blocked).toContain("This server's program changed.");
  expect(blocked).not.toContain("The server didn't pass the check.");
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  // No body left the page, and the pin was not touched.
  expect(sent).toBe(0);
  expect(storedDigest(storage)).toBe(CODE_DIGEST);

  await act(async () => {
    button(root, "Use the new version")?.props.onClick();
  });
  await act(async () => {
    button(root, "Yes, use it")?.props.onClick();
  });
  await settle();

  // Accepting keeps the refused turn there to retry; the next send re-enables.
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(storedDigest(storage)).toBe(OTHER_DIGEST);
  expect(button(root, "Retry last turn")).toBeDefined();
  root.unmount();
});

test("a send that verifies again refreshes the verified-at fact", async () => {
  const later = "2026-12-01T10:30:00.000Z";
  const refreshedConnection = {
    ...connection,
    client: {
      baseURL: "http://localhost:8080/",
      ensureVerified: async () => reportWithDigest(CODE_DIGEST, later),
      currentVerification: () => reportWithDigest(CODE_DIGEST, later),
      fetch: async () => fixtureSse("hello"),
      close: async () => {}
    }
  } as unknown as M1Connection;

  const root = await render({
    connect: async () => refreshedConnection,
    streamChat: streamM1Chat,
    storage: new MemoryStorage(),
    conversationStorage: null
  });

  await submit(root, "hello");
  await settle();

  await openSecurityDetails(root);

  // The card shows the check as a date once it is older than a day, and never
  // the exact second.
  expect(text(root)).toContain("Checked Dec 1, 2026");
  root.unmount();
});

test("a browser that cannot store the pin says so above the composer", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    conversationStorage: null
  });

  const notice = root.root.findByProps({ "data-testid": "m1-digest-unstored" });
  expect(visibleText(notice)).toContain("can't remember the security fingerprint");
  root.unmount();

  // An injected `null` is the test seam opting out, not a browser failure.
  const injected = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  expect(injected.root.findAllByProps({ "data-testid": "m1-digest-unstored" })).toHaveLength(0);
  injected.unmount();
});

test("preserves the local transcript across trust loss and retry", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("attestation", "peer lacks the attested key");
    },
    storage: null,
    conversationStorage: null
  });

  await submit(root, "preserve-this");

  expect(text(root)).toContain("The server didn't pass the check.");
  expect(text(root)).toContain("preserve-this");

  const retry = button(root, "Try again");
  expect(retry).toBeDefined();
  await act(async () => {
    retry?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  const rendered = text(root);
  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(rendered).toContain("preserve-this");
  expect(button(root, "Retry last turn")).toBeDefined();
  root.unmount();
});

test("distinguishes trust loss before and after the request started", async () => {
  const beforeRequest = await render({
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("attestation", "peer lacks the attested key");
    },
    storage: null,
    conversationStorage: null
  });

  await submit(beforeRequest, "not-sent");
  expect(text(beforeRequest)).toContain("No prompt was sent.");
  beforeRequest.unmount();

  const afterRequest = await render({
    connect: async () => connection,
    streamChat: async (_client, _context, _model, options) => {
      options?.onRequestStarted?.();
      throw new ChatFailure("attestation", "peer lacks the attested key");
    },
    storage: null,
    conversationStorage: null
  });

  await submit(afterRequest, "may-be-sent");
  const rendered = text(afterRequest);
  expect(rendered).toContain("may have been submitted");
  expect(rendered).not.toContain("No prompt was sent.");
  afterRequest.unmount();
});

test("stop keeps the partial reply, marks it interrupted, and drops the retry note", async () => {
  let aborted = false;
  let emit!: (text: string) => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const signal = options?.signal;
      emit = (delta) => options?.onDelta?.(delta);
      const fail = () => {
        aborted = true;
        reject(new ChatFailure("aborted", "stopped"));
      };

      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "abort-this");
  await act(async () => {
    emit("Half a thou");
  });
  await settle(180);
  expect(messageLog(root)).toContain("Half a thou");

  const stop = button(root, "Stop generating");
  expect(stop).toBeDefined();
  await act(async () => {
    stop?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  const rendered = text(root);
  expect(aborted).toBe(true);
  expect(rendered).toContain("abort-this");
  expect(rendered).toContain("Half a thou");
  expect(rendered).toContain("Reply interrupted");
  expect(root.root.findAllByProps({ "data-testid": "m1-turn-interrupted" })).toHaveLength(1);
  // The partial reply answers the turn, so there is nothing left to retry.
  expect(rendered).not.toContain("Retry the last turn");
  expect(button(root, "Retry last turn")).toBeUndefined();
  expect(button(root, "Discard last turn")).toBeUndefined();
  root.unmount();
});

test("retry on an interrupted reply replaces it and re-sends the turn", async () => {
  let emit!: (text: string) => void;
  let attempts = 0;
  const streamChat: typeof streamM1Chat = (_client, _context, model, options) => {
    attempts += 1;
    if (attempts === 1) {
      return new Promise((_resolve, reject) => {
        emit = (delta) => options?.onDelta?.(delta);
        const fail = () => reject(new ChatFailure("aborted", "stopped"));
        if (options?.signal?.aborted) {
          fail();
          return;
        }
        options?.signal?.addEventListener("abort", fail, { once: true });
      });
    }
    options?.onDelta?.("A fresh reply");
    return Promise.resolve({ text: "A fresh reply", model });
  };

  const storage = new MemoryStorage();
  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "wrong direction");
  await act(async () => {
    emit("Half a thou");
  });
  await settle(60);
  await act(async () => {
    button(root, "Stop generating")?.props.onClick();
    await Promise.resolve();
  });
  await settle();
  expect(text(root)).toContain("Reply interrupted.");

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-retry-interrupted" }).props.onClick();
    await Promise.resolve();
  });
  await settle();

  const rendered = text(root);
  expect(rendered).toContain("A fresh reply");
  expect(rendered).not.toContain("Half a thou");
  expect(rendered).not.toContain("Reply interrupted");
  expect(attempts).toBe(2);
  expect(occurrences(messageLog(root), "wrong direction")).toBe(1);
  root.unmount();

  // The replaced partial is gone from the stored transcript too.
  const reloaded = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  expect(messageLog(reloaded)).not.toContain("Half a thou");
  expect(messageLog(reloaded)).toContain("A fresh reply");
  reloaded.unmount();
});

test("a stream that resolves after the abort commits the partial once", async () => {
  let finish!: () => void;
  const streamChat: typeof streamM1Chat = (_client, _context, model, options) => {
    options?.onDelta?.("Partial words");
    return new Promise((resolve) => {
      finish = () => resolve({ text: "Partial words that finished late", model });
    });
  };

  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "resolve-after-abort");
  await settle(60);
  await act(async () => {
    button(root, "Stop generating")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  // The fake stream ignores the abort; it resolves afterwards.
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();

  const rendered = text(root);
  expect(rendered).toContain("Partial words");
  expect(rendered).not.toContain("finished late");
  expect(occurrences(rendered, "Reply interrupted")).toBe(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-turn-interrupted" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(2);
  root.unmount();
});

test("the live turn is inert so streamed controls are not focusable", async () => {
  let emit!: (text: string) => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise(() => {
      emit = (delta) => options?.onDelta?.(delta);
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "streaming-focus");
  await act(async () => {
    emit("```ts\nconst answer = 42;\n```");
  });
  await settle(60);

  const live = root.root.findByProps({ "data-testid": "m1-streaming-turn" });
  expect(live.props["aria-hidden"]).toBe("true");
  expect(live.props.inert).toBe("");
  root.unmount();
});

test("stop with nothing streamed keeps the user message and commits no reply", async () => {
  let aborted = false;
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const signal = options?.signal;
      const fail = () => {
        aborted = true;
        reject(new ChatFailure("aborted", "stopped"));
      };

      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "abort-this");

  const stop = button(root, "Stop generating");
  expect(stop).toBeDefined();
  await act(async () => {
    stop?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  const rendered = text(root);
  expect(aborted).toBe(true);
  expect(rendered).toContain("Stopped");
  expect(rendered).toContain("Retry the last turn or discard it below.");
  expect(rendered).toContain("abort-this");
  expect(rendered).not.toContain("Reply interrupted");
  expect(button(root, "Retry last turn")).toBeDefined();
  root.unmount();
});

test("a timed-out send with a partial reply keeps it and marks it interrupted", async () => {
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const signal = options?.signal;
      options?.onDelta?.("Half a thou");
      const fail = () => reject(new ChatFailure("timeout", "timed out"));

      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null,
    chatTimeoutMs: 5
  });

  await submit(root, "timeout-this");
  await settle(40);

  const rendered = text(root);
  expect(rendered).toContain("timeout-this");
  expect(rendered).toContain("Half a thou");
  expect(rendered).toContain("Reply interrupted");
  expect(button(root, "Retry last turn")).toBeUndefined();
  root.unmount();
});

test("a timed-out send with nothing streamed keeps the user message and commits no reply", async () => {
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const signal = options?.signal;
      const fail = () => reject(new ChatFailure("timeout", "timed out"));

      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null,
    chatTimeoutMs: 5
  });

  await submit(root, "timeout-this");
  await settle(40);

  const rendered = text(root);
  expect(rendered).toContain("timed out after less than a second");
  expect(rendered).toContain("Retry the last turn or discard it below.");
  expect(rendered).toContain("timeout-this");
  expect(rendered).not.toContain("Reply interrupted");
  expect(button(root, "Retry last turn")).toBeDefined();
  root.unmount();
});

test("a completed stream is not marked interrupted", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "finish-this");
  await settle();

  expect(text(root)).toContain("Fixture reply");
  expect(root.root.findAllByProps({ "data-testid": "m1-turn-interrupted" })).toHaveLength(0);
  root.unmount();
});

test("a protocol failure after tokens still commits nothing", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: async (_client, _context, _model, options) => {
      options?.onRequestStarted?.();
      options?.onDelta?.("Half a thou");
      throw new ChatFailure("protocol", "chat completion stream had a frame that was not JSON");
    },
    storage: null,
    conversationStorage: null
  });

  await submit(root, "malformed-this");
  await settle(60);

  const rendered = text(root);
  expect(rendered).toContain("malformed-this");
  expect(rendered).not.toContain("Half a thou");
  expect(rendered).not.toContain("Reply interrupted");
  expect(rendered).toContain("chat completion stream had a frame that was not JSON");
  expect(button(root, "Retry last turn")).toBeDefined();
  root.unmount();
});

test("shows a protocol failure without appending an assistant message", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("protocol", "chat completion stream had a frame that was not JSON");
    },
    storage: null,
    conversationStorage: null
  });

  await submit(root, "malformed-this");

  const rendered = text(root);
  expect(rendered).toContain("chat completion stream had a frame that was not JSON");
  expect(rendered).toContain("malformed-this");
  expect(rendered).toContain("No reply");
  const notice = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(notice.props.role).toBe("alert");
  // The container owns the space above the note — the anchored turn's `gap-4`
  // or the transcript notice column's `gap-3 pt-4` — so the note itself has no
  // margin to double it up.
  let slot = notice.parent;
  while (slot !== null && typeof slot.type !== "string") slot = slot.parent;
  expect(slot?.props.className).toMatch(/(?:^|\s)gap-[34](?:\s|$)/);
  expect(notice.props.className).not.toMatch(/(?:^|\s)-?m[tbyse]-/);
  expect(button(root, "Retry last turn")).toBeDefined();
  expect(button(root, "Discard last turn")).toBeDefined();
  root.unmount();
});

test("retries a failed turn in place without duplicating the user message", async () => {
  let attempts = 0;
  const flakyStream: typeof streamM1Chat = async (_client, _context, _model, options) => {
    attempts += 1;
    options?.onRequestStarted?.();
    if (attempts === 1) throw new ChatFailure("protocol", "transient frame");
    options?.onDelta?.("Recovered");
    return { text: "Recovered reply", model: "gpt-oss-120b" };
  };

  const root = await render({
    connect: async () => connection,
    streamChat: flakyStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "retry-me");
  expect(messageLog(root)).toContain("retry-me");
  expect(occurrences(messageLog(root), "retry-me")).toBe(1);

  await act(async () => {
    button(root, "Retry last turn")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(attempts).toBe(2);
  expect(messageLog(root)).toContain("Recovered reply");
  expect(occurrences(messageLog(root), "retry-me")).toBe(1);
  expect(text(root)).not.toContain("No reply");
  root.unmount();
});

test("discards a failed turn and persists the removal", async () => {
  const storage = new MemoryStorage();
  const root = await render({
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("protocol", "transient frame");
    },
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "discard-me");
  expect(messageLog(root)).toContain("discard-me");

  await act(async () => {
    button(root, "Discard last turn")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(text(root)).not.toContain("discard-me");
  expect(rows(root)).toHaveLength(0);
  root.unmount();

  const reloaded = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  expect(text(reloaded)).not.toContain("discard-me");
  reloaded.unmount();
});

test("does not claim a save when the write fails", async () => {
  const storage = new MemoryStorage();
  storage.failWrites = true;

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "write-fails");
  await settle();

  const rendered = text(root);
  expect(rendered).not.toContain("Saved in this browser only");
  expect(rendered).toContain("will be lost on reload");
  root.unmount();
});

test("quarantines an unsupported stored document instead of deleting it", async () => {
  const storage = new MemoryStorage();
  const raw = JSON.stringify({ version: 99, conversations: [] });
  storage.setItem(conversationStorageKey(TEST_USER), raw);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();

  expect(text(root)).toContain("A copy was set aside");
  expect(storage.getItem(conversationStorageKey(TEST_USER))).toBe(raw);
  expect(JSON.parse(storage.getItem(conversationQuarantineKey(TEST_USER)) ?? "{}").data).toBe(raw);

  await submit(root, "after-unsupported");
  await settle();

  expect(text(root)).toContain("after-unsupported");
  expect(JSON.parse(storage.getItem(conversationQuarantineKey(TEST_USER)) ?? "{}").data).toBe(raw);
  root.unmount();
});

test("keeps memory-only state when hydration cannot read storage", async () => {
  const storage = new MemoryStorage();
  storage.failReads = true;

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  expect(text(root)).toContain("couldn't be opened");
  expect(text(root)).toContain("will be lost on reload");

  await submit(root, "read-fails");
  await settle();

  expect(text(root)).toContain("read-fails");
  expect(storage.setCalls).toBe(0);
  root.unmount();
});

test("reports nested malformed v1 data before the first write", async () => {
  const storage = new MemoryStorage();
  const conversation = storedConversation("nested");
  const raw = JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    conversations: [
      {
        ...conversation,
        messages: [
          ...appendMessage([], conversation, {
            role: "user",
            text: "nested-prompt",
            deviceId: "device"
          }),
          { id: "invalid-message" }
        ]
      }
    ]
  });
  storage.setItem(conversationStorageKey(TEST_USER), raw);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();

  const rendered = text(root);
  expect(rendered).toContain("invalid or oversized entries");
  expect(rendered).toContain("A copy was set aside");
  expect(storage.getItem(conversationStorageKey(TEST_USER))).toBe(raw);
  expect(JSON.parse(storage.getItem(conversationQuarantineKey(TEST_USER)) ?? "{}").data).toBe(raw);
  root.unmount();
});

test("reports read-time conversation and message caps before writing", async () => {
  const storage = new MemoryStorage();
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  const conversations = Array.from({ length: M1_MAX_STORED_CONVERSATIONS + 1 }, (_, index) =>
    recordAt(`capped-${index}`, new Date(base + index * 60_000).toISOString())
  );
  const newest = conversations[conversations.length - 1] as ConversationRecord;
  let messages: Message[] = [];
  for (let index = 0; index < M1_MAX_STORED_MESSAGES + 10; index += 1) {
    messages = appendMessage(messages, newest, {
      role: "user",
      text: `capped message ${index}`,
      deviceId: "device"
    });
  }
  conversations[conversations.length - 1] = { ...newest, messages };
  const raw = JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    conversations
  });
  storage.setItem(conversationStorageKey(TEST_USER), raw);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();

  const rendered = text(root);
  expect(rendered).toContain("Older threads and messages are not being saved");
  expect(rendered).toContain("50 most recently active threads");
  expect(rendered).toContain("500 messages per thread");
  expect(storage.getItem(conversationStorageKey(TEST_USER))).toBe(raw);
  expect(JSON.parse(storage.getItem(conversationQuarantineKey(TEST_USER)) ?? "{}").data).toBe(raw);
  root.unmount();
});

test("hides local storage diagnostics on the blocked screen", async () => {
  const storage = new MemoryStorage();
  const raw = JSON.stringify({ version: 99, conversations: [] });
  storage.setItem(conversationStorageKey(TEST_USER), raw);

  const root = await render({
    connect: async () => {
      throw new Error("attestation fetch failed");
    },
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();

  // The failure state owns the screen; storage diagnostics stay off it.
  expect(text(root)).toContain("The server didn't pass the check.");
  expect(root.root.findAllByProps({ "data-testid": "m1-local-data-notice" })).toHaveLength(0);
  expect(text(root)).not.toContain("Local data notice");

  // Settings is still reachable, and clearing local data does not depend on
  // attestation: the row lives in Data whether or not the router verifies.
  await openSettings(root, "data");
  expect(button(root, "Clear local data")).toBeDefined();
  expect(JSON.stringify(storage.getItem(conversationStorageKey(TEST_USER)))).toBe(
    JSON.stringify(raw)
  );
  root.unmount();
});

test("keeps the blocked screen itself free of the clear-all action", async () => {
  const storage = new MemoryStorage();
  storage.failRemoves = true;
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");

  const root = await render({
    connect: async () => {
      throw new Error("attestation fetch failed");
    },
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();

  // The blocked screen does not carry the control; Settings → Data does.
  expect(root.root.findAllByProps({ "data-testid": "m1-local-data-notice" })).toHaveLength(0);
  expect(
    root.root.findAllByProps({ "data-testid": "m1-chat-shell" })[0]?.findAllByProps({
      "data-testid": "m1-clear-all-trigger"
    })
  ).toHaveLength(0);
  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBe("quarantine");

  await openSettings(root, "data");
  expect(button(root, "Clear local data")).toBeDefined();
  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBe("quarantine");
  root.unmount();
});

test("enables local-data clearing when only quarantine is present", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await clearLocalData(root);

  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBeNull();
  root.unmount();
});

test("keeps a quarantine write failure actionable when verified", async () => {
  const storage = new MemoryStorage();
  const raw = JSON.stringify({ version: 99, conversations: [] });
  storage.setItem(conversationStorageKey(TEST_USER), raw);
  storage.failWrites = true;

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();

  expect(text(root)).toContain("couldn't be opened, and a backup copy couldn't be set aside");
  expect(root.root.findAllByProps({ "data-testid": "m1-local-data-notice" })).toHaveLength(1);

  storage.failWrites = false;
  await clearLocalData(root);

  expect(storage.getItem(conversationStorageKey(TEST_USER))).toBeNull();
  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBeNull();

  await submit(root, "after-quarantine-recovery");
  await settle();
  expect(storage.getItem(conversationStorageKey(TEST_USER)) ?? "").toContain(
    "after-quarantine-recovery"
  );
  root.unmount();
});

test("keeps local-data clearing available when verified hydration read fails", async () => {
  const storage = new MemoryStorage();
  storage.failReads = true;

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  expect(text(root)).toContain("Your saved threads couldn't be opened");
  expect(root.root.findAllByProps({ "data-testid": "m1-local-data-notice" })).toHaveLength(1);

  storage.failReads = false;
  await clearLocalData(root);

  expect(storage.getItem(conversationStorageKey(TEST_USER))).toBeNull();
  root.unmount();
});

test("reports clear failure when verified and the live list is empty", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");
  storage.failRemoves = true;

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await clearLocalData(root);

  expect(text(root)).toContain("could not be cleared completely");
  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBe("quarantine");
  root.unmount();
});

test("surfaces truncation and keeps the newest messages on write", async () => {
  const storage = new MemoryStorage();
  const conversation = storedConversation("old");
  let messages: Message[] = [];
  for (let index = 0; index < M1_MAX_STORED_MESSAGES - 1; index += 1) {
    messages = appendMessage(messages, conversation, {
      role: index === M1_MAX_STORED_MESSAGES - 2 ? "assistant" : "user",
      text: `old ${index}`,
      deviceId: "device"
    });
  }
  expect(writeConversations(storage, TEST_USER, [{ ...conversation, messages }]).saved).toBe(true);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "newest-message");
  await settle();

  expect(text(root)).toContain("Older messages are not being saved");
  const stored = JSON.parse(storage.getItem(conversationStorageKey(TEST_USER)) ?? "{}");
  expect(stored.conversations[0].messages).toHaveLength(M1_MAX_STORED_MESSAGES);
  expect(stored.conversations[0].messages[0].text).toBe("old 1");
  expect(stored.conversations[0].messages.at(-2).text).toBe("newest-message");
  root.unmount();
});

test("keeps an updated older conversation when the conversation cap trims history", async () => {
  const storage = new MemoryStorage();
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  const seed = Array.from({ length: M1_MAX_STORED_CONVERSATIONS }, (_, index) =>
    recordAt(`seed-${index}`, new Date(base + index * 60_000).toISOString())
  );
  writeConversations(storage, TEST_USER, seed);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  expect(rows(root)).toHaveLength(M1_MAX_STORED_CONVERSATIONS);

  await act(async () => {
    button(root, "New thread")?.props.onClick();
  });
  expect(activeRowTitle(root)).toBe("");
  await submit(root, "conversation fifty-one");
  await settle();
  expect(text(root)).toContain("Older threads are not being saved");

  await act(async () => {
    button(root, "Open thread seed-1")?.props.onClick();
  });
  expect(activeRowTitle(root)).toBe("seed-1");
  await submit(root, "updated older conversation");
  await settle();
  root.unmount();

  const reloaded = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  expect(rows(reloaded)).toHaveLength(M1_MAX_STORED_CONVERSATIONS);
  expect(activeRowTitle(reloaded)).toBe("seed-1");
  const rendered = text(reloaded);
  expect(rendered).toContain("updated older conversation");
  expect(rendered).toContain("Fixture reply");
  reloaded.unmount();
});

test("provides the compact mobile layout contract", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  const shell = root.root.findByProps({ "data-testid": "m1-chat-shell" });
  expect(shell.props.className).toContain("h-dvh");
  expect(shell.props.className).toContain("overflow-hidden");

  const sidebar = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(sidebar).toBeDefined();

  const header = root.root.findByType("header");
  expect(header.props.className).toContain("shrink-0");
  expect(
    header.findAll(
      (node) => typeof node.props.className === "string" && node.props.className.includes("h-14")
    ).length
  ).toBeGreaterThan(0);

  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);

  const composer = root.root.findByProps({ "data-testid": "m1-composer" });
  expect(composer.props.className).toContain("w-full");
  expect(composer.props["data-variant"]).toBe("start");
  expect(root.root.findByType("textarea").props.placeholder).toBe("Message Cottage");
  expect(text(root)).not.toContain("Sealed to the verified enclave");
  root.unmount();
});

test("the signed-in shell starts with a skip link to the chat region", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  const shell = root.root.findByProps({ "data-testid": "m1-chat-shell" });
  const skip = root.root.findByProps({ "data-testid": "m1-skip-link" });

  // The first tab stop in the shell, before the sidebar's rows and kebabs.
  expect(shell.children[0]).toBe(skip);
  expect(skip.type).toBe("a");
  expect(skip.props.href).toBe("#m1-chat-main");
  expect(visibleText(skip)).toBe("Skip to thread");

  const main = root.root.findByType("main");
  expect(main.props.id).toBe("m1-chat-main");
  expect(main.props.tabIndex).toBe(-1);
  expect(main.props["data-m1-edge-swipe"]).toBeUndefined();
  root.unmount();
});

test("the signed-in shell renders exactly one main landmark", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(root.root.findAllByType("main")).toHaveLength(1);
  root.unmount();
});

test("the auth path renders exactly one main landmark", async () => {
  const root = await render({
    auth: signedInAuth({ getSession: async () => null }),
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  // AuthPageLayout owns the landmark; the M1 wrapper must not nest another.
  expect(root.root.findAllByType("main")).toHaveLength(1);
  root.unmount();
});

test("does not send while an IME composition is active", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  const textarea = root.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: "ime-text" } });
  });
  await act(async () => {
    textarea.props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      preventDefault() {},
      nativeEvent: { isComposing: true }
    });
  });

  expect(root.root.findByType("textarea").props.value).toBe("ime-text");
  root.unmount();
});

test("restores the conversation list and transcript from local storage", async () => {
  const storage = new MemoryStorage();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "persist-this");
  expect(text(root)).toContain("Fixture reply");
  root.unmount();

  const restored = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  const rendered = text(restored);
  expect(rendered).toContain("persist-this");
  expect(rendered).toContain("Fixture reply");
  expect(rows(restored)).toHaveLength(1);
  expect(activeRowTitle(restored)).toBe("persist-this");
  restored.unmount();
});

test("confirms and persists a single-conversation delete across reload", async () => {
  const storage = new MemoryStorage();
  const conversation = storedConversation("delete-me");
  writeConversations(storage, TEST_USER, [
    {
      ...conversation,
      messages: appendMessage([], conversation, {
        role: "user",
        text: "delete-me",
        deviceId: "device"
      })
    }
  ]);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await deleteConversation(root, "delete-me");
  expect(rows(root)).toHaveLength(0);
  root.unmount();

  const reloaded = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  expect(rows(reloaded)).toHaveLength(0);
  expect(text(reloaded)).not.toContain("delete-me");
  reloaded.unmount();
});

test("supports new, delete, and per-row removal for signed-in chats", async () => {
  const storage = new MemoryStorage();
  const conversation = storedConversation("first");
  writeConversations(storage, TEST_USER, [
    {
      ...conversation,
      messages: appendMessage([], conversation, {
        role: "user",
        text: "first",
        deviceId: "device"
      })
    }
  ]);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  expect(text(root)).toContain("first");
  expect(rows(root)).toHaveLength(1);

  await act(async () => {
    button(root, "New thread")?.props.onClick();
  });
  expect(activeRowTitle(root)).toBe("");
  expect(text(root)).toContain(M1_START_COPY.hero);

  await act(async () => {
    button(root, "Open thread first")?.props.onClick();
  });
  expect(activeRowTitle(root)).toBe("first");
  expect(text(root)).toContain("first");

  await deleteConversation(root, "first");
  expect(rows(root)).toHaveLength(0);
  expect(text(root)).not.toContain("first");

  await submit(root, "unique-second-prompt");
  expect(text(root)).toContain("Fixture reply");
  expect(rows(root)).toHaveLength(1);

  await deleteConversation(root, "unique-second-prompt");
  expect(rows(root)).toHaveLength(0);
  expect(text(root)).not.toContain("unique-second-prompt");
  root.unmount();

  const reloaded = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  expect(rows(reloaded)).toHaveLength(0);
  expect(text(reloaded)).not.toContain("unique-second-prompt");
  reloaded.unmount();
});

test("gates the composer while the session is loading", async () => {
  let resolveSession!: () => void;
  const auth = signedInAuth({
    getSession: () =>
      new Promise((resolve) => {
        resolveSession = () => resolve(null);
      })
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-loading" })).toHaveLength(1);
  expect(text(root)).toContain("Restoring your session");
  expect(root.root.findAllByType("textarea")).toHaveLength(0);

  await act(async () => {
    resolveSession();
    await Promise.resolve();
  });
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  root.unmount();
});

test("signs in through the gate and only then shows the composer", async () => {
  const signIns: Array<{ email: string; password: string }> = [];
  const auth = signedInAuth({
    getSession: async () => null,
    signIn: async (input) => {
      signIns.push(input);
    }
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);
  expect(root.root.findAllByType("textarea")).toHaveLength(0);

  await signInWithEmail(root, "person@example.test");

  expect(signIns).toEqual([{ email: "person@example.test", password: "a-long-enough-password" }]);
  expect(cachedEntitled()).toBe(true);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(text(root)).toContain(M1_START_COPY.hero);
  root.unmount();
});

test("validates the required name and 12-character password on sign-up", async () => {
  const signUps: Array<{ email: string; password: string; name: string }> = [];
  const auth = signedInAuth({
    getSession: async () => null,
    signIn: async () => {
      throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD", 401);
    },
    signUp: async (input) => {
      signUps.push(input);
      return { sessionCreated: true };
    },
    sendVerificationEmail: async () => {}
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await openCreate(root);
  expect(
    root.root.findAllByType("input").filter((node) => node.props.id === "m1-auth-name")
  ).toHaveLength(1);

  await fill(root, "m1-auth-name", "  ");
  await fill(root, "m1-auth-password", "a-long-enough-password");
  await submitAuth(root);
  expect(text(root)).toContain("Enter your name.");
  expect(signUps).toHaveLength(0);

  await fill(root, "m1-auth-name", "Person");
  await fill(root, "m1-auth-password", "short");
  await submitAuth(root);
  expect(text(root)).toContain("Use a password of at least 12 characters.");
  expect(signUps).toHaveLength(0);

  await fill(root, "m1-auth-password", "a-long-enough-password");
  await submitAuth(root);

  expect(signUps).toEqual([
    {
      email: "person@example.test",
      password: "a-long-enough-password",
      name: "Person"
    }
  ]);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  root.unmount();
});

test("sign-up without a session shows the verification card and can resend", async () => {
  const signUps: Array<{ email: string; password: string; name: string }> = [];
  const resends: Array<{ email: string }> = [];
  const auth = signedInAuth({
    getSession: async () => null,
    signIn: async () => {
      throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD", 401);
    },
    signUp: async (input) => {
      signUps.push(input);
      return { sessionCreated: false };
    },
    sendVerificationEmail: async (input) => {
      resends.push(input);
    }
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await openCreate(root);

  await fill(root, "m1-auth-name", "Person");
  await fill(root, "m1-auth-password", "a-long-enough-password");
  await submitAuth(root);

  expect(signUps).toEqual([
    { email: "person@example.test", password: "a-long-enough-password", name: "Person" }
  ]);
  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-verify-email" })).toHaveLength(1);
  expect(text(root)).toContain("Check your inbox");
  expect(text(root)).toContain("person@example.test");
  expect(root.root.findAllByType("textarea")).toHaveLength(0);

  await act(async () => {
    authButton(root, "Resend verification email")?.props.onClick();
  });
  await settle();

  expect(resends).toEqual([{ email: "person@example.test" }]);
  expect(text(root)).toContain("If that address still needs verification, we sent a new email.");

  await act(async () => {
    authButton(root, "Back to sign in")?.props.onClick();
  });
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);
  root.unmount();
});

test("sign-in with an unverified address shows the verification card", async () => {
  const auth = signedInAuth({
    getSession: async () => null,
    signIn: async () => {
      throw new AuthFailure("EMAIL_NOT_VERIFIED", 403);
    }
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await signInWithEmail(root, "person@example.test");

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-verify-email" })).toHaveLength(1);
  expect(text(root)).toContain("person@example.test");
  expect(text(root)).toContain("Check your inbox");
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  root.unmount();
});

test("uses the minted entitlement token and shows the unentitled gate", async () => {
  const auth = signedInAuth({
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => {
      throw new AuthFailure("entitlement", 402);
    }
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-unentitled" })).toHaveLength(1);
  expect(text(root)).toContain("This needs a paid plan.");
  expect(text(root)).toContain("Choose a plan to continue.");
  expect(text(root)).not.toContain("This account can't chat yet");
  expect(text(root)).not.toContain("Contact the person who invited you.");
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  expect(authButton(root, "Sign out")).toBeDefined();
  root.unmount();
});

test("retries an unavailable auth service and then enters the chat", async () => {
  let sessions = 0;
  const auth = signedInAuth({
    getSession: async () => {
      sessions += 1;
      if (sessions === 1) throw new AuthFailure("network");
      return { userId: "user-1", entitled: true };
    }
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-unavailable" })).toHaveLength(1);
  expect(text(root)).toContain("Can't reach Cottage");
  expect(text(root)).toContain("Could not reach the sign-in service");
  expect(root.root.findAllByType("textarea")).toHaveLength(0);

  await act(async () => {
    authButton(root, "Try again")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(sessions).toBe(2);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  root.unmount();
});

test("sign-out clears the token and the signed-in renderer state", async () => {
  let signedOut = 0;
  const auth = signedInAuth({
    signOut: async () => {
      signedOut += 1;
    }
  });

  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(cachedEntitled()).toBe(true);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);

  await signOut(root);

  expect(signedOut).toBe(1);
  expect(cachedEntitled()).toBeNull();
  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  root.unmount();
});

test("a proxy 401 returns to the sign-in gate and clears the token", async () => {
  const auth = signedInAuth();
  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("unauthenticated", "the session is not authenticated", 401);
    },
    storage: null,
    conversationStorage: null
  });

  await submit(root, "expire-this");

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);
  expect(text(root)).toContain("Your session expired. Sign in again.");
  expect(cachedEntitled()).toBeNull();
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  root.unmount();
});

test("a proxy 402 shows the unentitled gate and a 503 keeps the chat with safe copy", async () => {
  const store = new MemoryStorage();
  const unentitled = await render({
    auth: signedInAuth(),
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("entitlement", "the account is not entitled", 402);
    },
    storage: null,
    conversationStorage: store
  });

  await submit(unentitled, "paywall-this");
  expect(
    unentitled.root.findAllByProps({ "data-testid": "m1-auth-state-unentitled" })
  ).toHaveLength(1);
  expect(text(unentitled)).toContain("This needs a paid plan.");
  expect(text(unentitled)).toContain("Choose a plan to continue.");
  expect(unentitled.root.findAllByType("textarea")).toHaveLength(0);
  // The turn is appended and saved before dispatch, so the gate replaces the
  // chat but does not remove what the person already sent. The settings surface
  // describes exactly this in its usage row.
  expect(store.getItem(conversationStorageKey(TEST_USER))).toContain("paywall-this");
  unentitled.unmount();

  const unavailable = await render({
    auth: signedInAuth(),
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("auth_unavailable", "authentication is unavailable", 503);
    },
    storage: null,
    conversationStorage: null
  });

  await submit(unavailable, "auth-outage-this");
  expect(text(unavailable)).toContain("Authentication unavailable. Try again.");
  expect(unavailable.root.findAllByType("textarea")).toHaveLength(1);
  expect(
    unavailable.root.findAllByProps({ "data-testid": "m1-auth-state-unavailable" })
  ).toHaveLength(0);
  unavailable.unmount();
});

test("the entitlement token never reaches local storage or the console", async () => {
  const token = entitlementToken(true, "storage-marker");
  const storage = new MemoryStorage();
  const auth = signedInAuth({
    getSession: async () => null,
    mintToken: async () => token
  });

  const logged: unknown[][] = [];
  const original = {
    log: console.log,
    debug: console.debug,
    info: console.info,
    warn: console.warn,
    error: console.error
  };
  console.log = (...args: unknown[]) => logged.push(args);
  console.debug = (...args: unknown[]) => logged.push(args);
  console.info = (...args: unknown[]) => logged.push(args);
  console.warn = (...args: unknown[]) => logged.push(args);
  console.error = (...args: unknown[]) => logged.push(args);

  try {
    const root = await render({
      auth,
      connect: async () => connection,
      streamChat: fixtureStream,
      storage,
      conversationStorage: storage
    });

    await signInWithEmail(root, "person@example.test");
    await submit(root, "storage-check");
    await settle();

    expect(storage.snapshot()).not.toContain(token);
    expect(storage.snapshot()).not.toContain("eyJ");
    expect(JSON.stringify(logged)).not.toContain(token);
    expect(JSON.stringify(logged)).not.toContain("eyJ");
    root.unmount();
  } finally {
    console.log = original.log;
    console.debug = original.debug;
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
  }
});

test("sign-out clears that account's transcript and B still sees zero", async () => {
  const storage = new MemoryStorage();
  const auth = accountAuth("user-a");
  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "alpha-only");
  await settle();
  expect(storage.getItem(conversationStorageKey("user-a")) ?? "").toContain("alpha-only");
  expect(storage.getItem(conversationStorageKey("user-b"))).toBeNull();

  await signOut(root);
  expect(text(root)).toContain("Sign in");
  expect(text(root)).not.toContain("alpha-only");
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  expect(storage.getItem(conversationStorageKey("user-a"))).toBeNull();
  expect(storage.getItem(conversationQuarantineKey("user-a"))).toBeNull();

  await signInWithEmail(root, "b@example.test");

  expect(rows(root)).toHaveLength(0);
  expect(text(root)).not.toContain("alpha-only");
  expect(storage.getItem(conversationStorageKey("user-b"))).toBeNull();

  await submit(root, "beta-only");
  await settle();
  expect(storage.getItem(conversationStorageKey("user-b")) ?? "").toContain("beta-only");
  expect(storage.getItem(conversationStorageKey("user-a"))).toBeNull();

  await signOut(root);
  expect(storage.getItem(conversationStorageKey("user-b"))).toBeNull();

  await signInWithEmail(root, "a@example.test");

  expect(rows(root)).toHaveLength(0);
  expect(text(root)).not.toContain("alpha-only");
  expect(text(root)).not.toContain("beta-only");
  root.unmount();
});

test("a proxy 401 keeps the stored transcript for the same account", async () => {
  const storage = new MemoryStorage();
  const auth = accountAuth("user-a");
  const root = await render({
    auth,
    connect: async () => connection,
    streamChat: async () => {
      throw new ChatFailure("unauthenticated", "the session is not authenticated", 401);
    },
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "expired-session-keeps-this");
  await settle();
  expect(storage.getItem(conversationStorageKey("user-a")) ?? "").toContain(
    "expired-session-keeps-this"
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);

  await signInWithEmail(root, "a@example.test");

  expect(text(root)).toContain("expired-session-keeps-this");
  root.unmount();
});

test("shows the signed-out gate without chat chrome while attestation fails", async () => {
  const auth = signedInAuth({ getSession: async () => null });
  const root = await render({
    auth,
    connect: async () => {
      throw new Error("attestation fetch failed");
    },
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-signed-out" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-auth-form" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar" })).toHaveLength(0);
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  root.unmount();
});

test("the sidebar search opens the command palette and Escape closes it", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage()
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" })).toHaveLength(0);

  await act(async () => {
    button(root, "Search threads and commands")?.props.onClick();
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(0);

  const input = root.root.findByProps({ role: "combobox" });
  expect(input.props.placeholder).toBe("Search threads, projects, or commands…");
  await act(async () => {
    input.props.onChange({ target: { value: "new chat" } });
  });

  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-command-palette" })
      .props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  });

  await settle(SURFACE_EXIT_MS);
  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" })).toHaveLength(0);
  expect(
    root.root
      .findAllByType("button")
      .filter((node) => node.props["data-testid"] === "m1-sidebar-search")
  ).toHaveLength(1);
  root.unmount();
});

test("the palette starts a new thread while a reply streams and it finishes behind it", async () => {
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model) =>
    new Promise((resolve) => {
      finish = () => resolve({ text: "Done", model });
    });

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "busy-palette");
  await settle();

  await act(async () => {
    button(root, "Search threads and commands")?.props.onClick();
  });
  const newChat = root.root
    .findAllByProps({ "data-testid": "m1-command-item" })
    .find((node) => node.props["data-id"] === "new-chat");
  await act(async () => {
    newChat?.props.onClick();
  });
  await settle(SURFACE_EXIT_MS);

  // The new-thread draft opens; the running row keeps its normal glyph and
  // gains the single ring instead of refusing every row.
  expect(root.root.findAllByProps({ "data-testid": "m1-busy-notice" })).toHaveLength(0);
  expect(activeRowTitle(root)).toBe("");
  expect(rows(root)).toHaveLength(1);
  expect(
    rows(root)[0]!.parent!.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })
  ).toHaveLength(1);
  expect(
    rows(root)[0]!.findAllByProps({ "data-testid": "m1-sidebar-chat-glyph" }).length
  ).toBeGreaterThan(0);
  expect(rows(root)[0]!.props.disabled).toBeUndefined();

  // Finishing in the background must not yank the reader back to that thread.
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();
  expect(activeRowTitle(root)).toBe("");
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })).toHaveLength(0);

  // The saved reply is waiting in the original thread when they return.
  await act(async () => {
    button(root, "Open thread busy-palette")?.props.onClick();
  });
  await settle();
  expect(activeRowTitle(root)).toBe("busy-palette");
  expect(text(root)).toContain("Done");

  root.unmount();
});

test("switching threads while one streams leaves only the running row marked", async () => {
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model) =>
    new Promise((resolve) => {
      finish = () => resolve({ text: "Background answer", model });
    });
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordAt("sender", localIso(0)),
    recordAt("other", localIso(3))
  ]);

  const root = await render({
    connect: async () => connection,
    streamChat: waitingStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  expect(activeRowTitle(root)).toBe("sender");
  await submit(root, "keep going");
  await settle();
  expect(activeRowTitle(root)).toBe("sender");
  expect(rows(root)).toHaveLength(2);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })).toHaveLength(1);
  expect(rows(root)[0]!.findAllByProps({ "data-testid": "m1-sidebar-running-glyph" })).toHaveLength(
    0
  );

  await act(async () => {
    button(root, "Open thread other")?.props.onClick();
  });
  await settle();

  // Switching is allowed; the ring stays on the sender row only.
  expect(activeRowTitle(root)).toBe("other");
  expect(text(root)).not.toContain("keep going");
  const rings = root.root.findAllByProps({ "data-testid": "m1-sidebar-running-ring" });
  expect(rings).toHaveLength(1);
  const senderRow = rows(root).find((row) => visibleText(row).includes("sender"))!;
  const otherRow = rows(root).find((row) => visibleText(row).includes("other"))!;
  expect(
    senderRow.parent!.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })
  ).toHaveLength(1);
  expect(
    otherRow.parent!.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })
  ).toHaveLength(0);
  expect(senderRow.props.disabled).toBeUndefined();
  expect(otherRow.props.disabled).toBeUndefined();

  // The background answer commits to the sender and never steals focus from
  // the thread the reader switched to.
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await settle();
  expect(activeRowTitle(root)).toBe("other");
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })).toHaveLength(0);

  await act(async () => {
    button(root, "Open thread sender")?.props.onClick();
  });
  await settle();
  expect(activeRowTitle(root)).toBe("sender");
  expect(text(root)).toContain("Background answer");
  root.unmount();
});

test("the account footer opens the settings page with real sections and no menu", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    canManageDevices: true
  });
  await settle();

  await openSettings(root);

  const page = root.root.findByProps({ "data-testid": "m1-settings-page" });
  // A route, not a dialog: the sidebar stays reachable and no scrim mounts.
  expect(page.props.role).toBeUndefined();
  expect(root.root.findAllByProps({ role: "dialog" })).toHaveLength(0);
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  // The chat stays mounted behind the page so a reply can keep streaming.
  expect(root.root.findByProps({ "data-testid": "m1-chat-column" })).toBeDefined();

  const rendered = text(root);
  expect(rendered).toContain("Settings");
  // The rail lists every tab, and the page shows the first one.
  const nav = root.root.findByProps({ "data-testid": "m1-settings-nav" });
  expect(visibleText(nav)).toContain("Appearance");
  expect(visibleText(nav)).toContain("Instructions");
  expect(visibleText(nav)).toContain("Data");
  expect(visibleText(nav)).toContain("Devices");
  expect(visibleText(nav)).toContain("Trust");
  // The Account tab is gone; sign-out lives in the account menu.
  expect(visibleText(nav)).not.toContain("Account");
  // Tests render without a ThemeProvider: the theme row is absent, not
  // disabled, and text size keeps Appearance on the page.
  expect(rendered).toContain("Appearance");
  expect(rendered).toContain("Text size");
  expect(rendered).not.toContain("System follows your device");
  expect(
    page.findAllByType("a").filter((node) => node.props.href !== "mailto:support@cottage.ai")
  ).toHaveLength(0);
  root.unmount();
});

test("the shell switch lives in the composer popover, not in Settings", async () => {
  const { commands } = agentCommands();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture({
      ...commands,
      localBashGet: async () => true,
      localBashSet: async (enabled) => enabled
    })
  });
  await settle();

  const trigger = root.root.findByProps({ "data-testid": "m1-permission-picker-trigger" });
  await act(async () => trigger.props.onClick());
  const shellSwitch = root.root.findByProps({ role: "switch" });
  expect(shellSwitch.props["aria-label"]).toBe("Shell commands");
  expect(shellSwitch.props["aria-checked"]).toBe(true);

  await openSettings(root, "permissions");
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-local-bash" })).toHaveLength(0);
  root.unmount();
});

test("the globe toggle lives in the composer and applies live, not in Settings", async () => {
  const { commands } = agentCommands();
  let sets = 0;
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture({
      ...commands,
      webSearchGet: async () => false,
      webSearchSet: async (enabled) => {
        sets += 1;
        return enabled;
      }
    })
  });
  await settle();

  const globe = root.root.findByProps({ "data-testid": "m1-web-search-toggle" });
  expect(globe.props["aria-pressed"]).toBe(false);
  await act(async () => {
    await globe.props.onClick();
  });
  await settle();
  expect(sets).toBe(1);
  expect(
    root.root.findByProps({ "data-testid": "m1-web-search-toggle" }).props["aria-pressed"]
  ).toBe(true);

  await openSettings(root, "permissions");
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-web-search" })).toHaveLength(0);
  root.unmount();
});

test("an agent that omits the web search commands keeps the row off Permissions", async () => {
  const { commands } = agentCommands();
  const partial = { ...commands };
  delete partial.webSearchGet;
  delete partial.webSearchSet;
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(partial)
  });
  await settle();

  await openSettings(root, "permissions");
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-web-search" })).toHaveLength(0);
  root.unmount();
});

test("a build without the agent commands hides the Permissions tab and keeps shell off", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage()
  });
  await settle();

  await openSettings(root);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-tab-permissions" })).toHaveLength(
    0
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-local-bash" })).toHaveLength(0);
  root.unmount();
});

test("the Devices tab manages devices and never lists sessions", async () => {
  // Native hosts the device table inline from its ports, so the tab is the
  // surface rather than a row that opens another page. The sign-in list lives
  // on the separate `/sessions` page, so the panel mounts devices-only here.
  const sessionsPort = {
    list: async () => ({
      kind: "ok" as const,
      sessions: [
        {
          id: "session-one",
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
          expiresAt: new Date(2027, 0, 30, 12, 0, 0).toISOString(),
          ipAddress: null,
          userAgent: null,
          current: true
        }
      ]
    }),
    revoke: async () => ({ kind: "revoked" as const, current: false })
  };

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    canManageDevices: false,
    canManageSessions: true,
    sessions: sessionsPort
  });
  await settle();

  await openSettings(root, "devices");
  await settle();

  const page = root.root.findByProps({ "data-testid": "m1-settings-page" });
  // The page names the tab; the panel does not repeat it as a heading.
  const headings = page
    .findAllByType("h2")
    .map((node) => visibleText(node).trim())
    .filter((label) => label.length > 0);
  expect(headings).toEqual(["Devices"]);
  expect(page.findAllByType("h3")).toHaveLength(0);
  expect(page.findAllByProps({ "aria-label": "Signed-in sessions" })).toHaveLength(0);
  const rendered = visibleText(page);
  expect(rendered).not.toContain("No sessions.");
  expect(rendered).not.toContain("Device management is not available");
  // The device table is still the tab's content.
  expect(rendered).toContain("Linked to this account");
  root.unmount();
});

test("the Devices tab offers no way to sign a session out", async () => {
  const sessionsPort = {
    list: async () => ({
      kind: "ok" as const,
      sessions: [
        {
          id: "session-one",
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
          expiresAt: new Date(2027, 0, 30, 12, 0, 0).toISOString(),
          ipAddress: null,
          userAgent: null,
          current: true
        }
      ]
    }),
    revoke: async () => ({ kind: "revoked" as const, current: true })
  };

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    canManageDevices: false,
    canManageSessions: true,
    sessions: sessionsPort
  });
  await settle();

  await openSettings(root, "devices");
  await settle();

  const page = root.root.findByProps({ "data-testid": "m1-settings-page" });
  const signOut = page
    .findAllByType("button")
    .filter((node) => visibleText(node).replace(/\s+/g, " ").trim() === "Sign out");
  expect(signOut).toHaveLength(0);
  // The surface is devices-only: neither group of sessions is drawn, so there
  // is nothing on the tab that could sign a session out.
  expect(page.findAllByProps({ "aria-label": "Sessions" })).toHaveLength(0);
  expect(page.findAllByProps({ "aria-label": "Signed-in sessions" })).toHaveLength(0);
  expect(visibleText(page)).not.toContain("Sign out all other sessions");
  root.unmount();
});

test("the Devices tab stays honest when the build cannot manage devices", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    canManageDevices: false,
    canManageSessions: false
  });
  await settle();

  await openSettings(root, "devices");

  const page = root.root.findByProps({ "data-testid": "m1-settings-page" });
  expect(page.findAllByProps({ "aria-label": "Sessions" })).toHaveLength(0);
  expect(visibleText(page)).toContain("You can't manage devices in this version.");
  expect(
    page.findAllByType("a").filter((node) => node.props.href !== "mailto:support@cottage.ai")
  ).toHaveLength(0);
  root.unmount();
});

test("the rail switches settings tabs without leaving the page", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage()
  });
  await settle();

  await openSettings(root);
  // Appearance is the landing tab and the rail says so.
  expect(
    root.root.findByProps({ "data-testid": "m1-settings-tab-appearance" }).props["aria-current"]
  ).toBe("page");
  expect(root.root.findAllByProps({ "aria-labelledby": "m1-settings-appearance" })).toHaveLength(1);

  await selectSettingsTab(root, "trust");
  expect(root.root.findAllByProps({ "aria-labelledby": "m1-settings-appearance" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "aria-labelledby": "m1-settings-trust" })).toHaveLength(1);
  expect(
    root.root.findByProps({ "data-testid": "m1-settings-tab-trust" }).props["aria-current"]
  ).toBe("page");
  expect(
    root.root.findByProps({ "data-testid": "m1-settings-tab-appearance" }).props["aria-current"]
  ).toBeUndefined();

  // The chat stays mounted behind the page for every tab.
  expect(root.root.findByProps({ "data-testid": "m1-chat-column" })).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(1);

  root.unmount();
});

test("clear all is its own row in Settings → Data, not inside the storage notice", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();

  // The notice explains the copy; it no longer carries the action.
  const notice = root.root.findByProps({ "data-testid": "m1-local-data-notice" });
  expect(notice.findAllByType("button")).toHaveLength(0);
  expect(visibleText(notice)).toContain("Settings → Data");

  await openSettings(root, "data");
  const data = root.root.findByProps({ "aria-labelledby": "m1-settings-data" });
  expect(visibleText(data)).toContain(
    "Removes this browser's stored copy for this account, including an unreadable copy set aside."
  );

  await act(async () => {
    data.findByProps({ "data-testid": "m1-clear-all-trigger" }).props.onClick();
  });

  const confirm = root.root.findByProps({ "data-testid": "m1-clear-all-confirm" });
  expect(confirm.props.role).toBe("alertdialog");
  expect(confirm.props["aria-modal"]).toBe("true");
  const question = root.root.findByProps({ id: confirm.props["aria-describedby"] });
  expect(visibleText(question)).toBe(
    "Clear current and set-aside local data? This removes the stored copy on this device. It can't be undone."
  );

  // Opening the question removes nothing; the second press is the action.
  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBe("quarantine");
  root.unmount();
});

test("the clear-all confirmation traps Tab between Cancel and the action", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");
  const focused: string[] = [];
  const active: { current: FocusNode | null } = { current: null };
  const nodes = focusNodes(focused, active);
  const root = await renderWithFocus(
    {
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: storage
    },
    nodes
  );
  await settle();
  await openSettings(root, "data");
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-clear-all-trigger" }).props.onClick();
  });

  const confirm = root.root.findByProps({ "data-testid": "m1-clear-all-confirm" });
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    get activeElement() {
      return active.current;
    }
  };
  try {
    let prevented = 0;
    active.current = nodes.nodeFor("m1-clear-all-confirm-button", false);
    act(() => {
      confirm.props.onKeyDown({
        key: "Tab",
        shiftKey: false,
        preventDefault: () => {
          prevented += 1;
        },
        stopPropagation: () => {}
      });
    });
    expect(prevented).toBe(1);
    expect(focused.at(-1)).toBe("m1-clear-all-cancel");

    active.current = nodes.nodeFor("m1-clear-all-cancel", false);
    act(() => {
      confirm.props.onKeyDown({
        key: "Tab",
        shiftKey: true,
        preventDefault: () => {
          prevented += 1;
        },
        stopPropagation: () => {}
      });
    });
    expect(prevented).toBe(2);
    expect(focused.at(-1)).toBe("m1-clear-all-confirm-button");
  } finally {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  }

  root.unmount();
});

test("Escape cancels the clear-all confirmation and leaves Settings open", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");
  const focused: string[] = [];
  const active: { current: FocusNode | null } = { current: null };
  const nodes = focusNodes(focused, active);
  const root = await renderWithFocus(
    {
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: storage
    },
    nodes
  );
  await settle();
  await openSettings(root, "data");
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-clear-all-trigger" }).props.onClick();
  });

  const confirm = root.root.findByProps({ "data-testid": "m1-clear-all-confirm" });
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    get activeElement() {
      return active.current;
    }
  };
  let prevented = 0;
  let stopped = 0;
  try {
    act(() =>
      confirm.props.onKeyDown({
        key: "Escape",
        preventDefault: () => {
          prevented += 1;
        },
        stopPropagation: () => {
          stopped += 1;
        }
      })
    );
  } finally {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  }

  expect(prevented).toBe(1);
  expect(stopped).toBe(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-clear-all-confirm" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(1);
  expect(focused.at(-1)).toBe("m1-clear-all-trigger");
  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBe("quarantine");

  root.unmount();
});

test("Escape reaches the open confirmation even when focus has left it", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();
  await openSettings(root, "data");

  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    get activeElement() {
      return null;
    },
    addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
      listeners.set(type, handler);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    }
  };
  let prevented = 0;
  let stopped = 0;
  try {
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-clear-all-trigger" }).props.onClick();
    });
    expect(listeners.has("keydown")).toBe(true);

    act(() =>
      listeners.get("keydown")?.({
        key: "Escape",
        preventDefault: () => {
          prevented += 1;
        },
        stopPropagation: () => {
          stopped += 1;
        }
      })
    );
  } finally {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  }

  expect(prevented).toBe(1);
  expect(stopped).toBe(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-clear-all-confirm" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(1);

  root.unmount();
});

test("confirming clear all removes the local copy and returns focus to the row", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");
  const focused: string[] = [];
  const active: { current: FocusNode | null } = { current: null };
  const nodes = focusNodes(focused, active);
  const root = await renderWithFocus(
    {
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: storage
    },
    nodes
  );
  await settle();
  await openSettings(root, "data");
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-clear-all-trigger" }).props.onClick();
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-clear-all-confirm-button" }).props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBeNull();
  expect(root.root.findAllByProps({ "data-testid": "m1-clear-all-confirm" })).toHaveLength(0);
  expect(focused.at(-1)).toBe("m1-clear-all");

  root.unmount();
});

test("a refused clear keeps the question open and reports it there", async () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationQuarantineKey(TEST_USER), "quarantine");
  storage.failRemoves = true;

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });
  await settle();
  await openSettings(root, "data");
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-clear-all-trigger" }).props.onClick();
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-clear-all-confirm-button" }).props.onClick();
    await Promise.resolve();
  });
  await settle();

  // The question stays open so the choice can be retried or abandoned.
  expect(root.root.findAllByProps({ "data-testid": "m1-clear-all-confirm" })).toHaveLength(1);
  expect(text(root)).toContain(
    "The stored copy could not be removed. Storage is unavailable or blocked."
  );
  expect(storage.getItem(conversationQuarantineKey(TEST_USER))).toBe("quarantine");
  root.unmount();
});

test("Back leaves the page and returns focus to the account trigger", async () => {
  const focused: string[] = [];
  const active: { current: FocusNode | null } = { current: null };
  const nodes = focusNodes(focused, active);
  const root = await renderWithFocus(
    {
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null
    },
    nodes
  );
  await settle();

  await openSettings(root);
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-settings-nav-back" }).props.onClick();
  });

  expect(focused.at(-1)).toBe("Account and settings");
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(0);
  // The chat is visible and no longer inert (the effect removes the attribute
  // from the host node; the test tree exposes the wrapper).
  expect(root.root.findByProps({ "data-testid": "m1-chat-column" })).toBeDefined();
  root.unmount();
});

test("Escape leaves the settings page for the chat", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  const listeners: Array<(event: Record<string, unknown>) => void> = [];
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
      if (type === "keydown") listeners.push(handler);
    },
    removeEventListener: () => {},
    getElementById: () => null,
    get activeElement() {
      return null;
    }
  };
  try {
    await openSettings(root);
    expect(listeners.length).toBeGreaterThan(0);

    await act(async () => {
      listeners.at(-1)?.({
        key: "Escape",
        defaultPrevented: false,
        preventDefault: () => {},
        stopPropagation: () => {}
      });
    });

    expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(0);
  } finally {
    try {
      // Unmount while the stub document still exists so effect cleanups that
      // remove listeners do not throw on an undefined document.
      root.unmount();
    } finally {
      if (previous === undefined) delete globals.document;
      else globals.document = previous;
    }
  }
});

test("security details opens above the page and leaves it in place", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage()
  });
  await settle();

  await openSettings(root, "trust");

  expect(root.root.findAllByProps({ "data-testid": "m1-trust-report" }).length).toBeGreaterThan(0);
  // The report lives in the page; nothing overlays it.
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "aria-modal": "true" })).toHaveLength(0);
  root.unmount();
});

test("the palette's Settings action closes the palette and opens settings", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await act(async () => {
    button(root, "Search threads and commands")?.props.onClick();
  });

  const settingsItem = root.root
    .findAllByProps({ "data-testid": "m1-command-item" })
    .find((node) => node.props["data-id"] === "settings");
  await act(async () => {
    settingsItem?.props.onClick();
  });

  await settle(SURFACE_EXIT_MS);
  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(1);
  root.unmount();
});

test("the settings rail does not stack the command palette over the page", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  await openSettings(root);

  // The rail lists sections instead of chat actions, so there is no command
  // trigger to open a palette over the page.
  expect(button(root, "Search threads and commands")).toBeUndefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(1);
  root.unmount();
});

test("the palette's Devices command opens Settings on the Devices tab", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    canManageDevices: true
  });
  await act(async () => {
    button(root, "Search threads and commands")?.props.onClick();
  });
  const items = root.root.findAllByProps({ "data-testid": "m1-command-item" });
  const labels = items.map((node) => visibleText(node).replace(/\s+/g, " ").trim());
  expect(labels).toContain("Devices");
  // Sessions are not a search destination: the command names devices only.
  expect(labels.some((label) => label.toLowerCase().includes("session"))).toBe(false);

  const devices = items.find((node) => node.props["data-id"] === "devices");
  await act(async () => {
    devices?.props.onClick();
  });
  await settle(SURFACE_EXIT_MS);

  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(1);
  expect(
    root.root.findByProps({ "data-testid": "m1-settings-tab-devices" }).props["aria-current"]
  ).toBe("page");
  root.unmount();
});

test("the palette's Devices command needs a destination", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    canManageDevices: false,
    canManageSessions: true
  });
  await act(async () => {
    button(root, "Search threads and commands")?.props.onClick();
  });
  const ids = root.root
    .findAllByProps({ "data-testid": "m1-command-item" })
    .map((node) => node.props["data-id"]);
  // No session port means no Devices panel, so the command would land on an
  // empty tab.
  expect(ids).not.toContain("devices");
  root.unmount();
});

test("the shell never reloads the document to change surface", () => {
  const files = [
    "M1Chat.tsx",
    "M1Sidebar.tsx",
    "shell/AccountButton.tsx",
    "shell/AccountMenu.tsx",
    "overlays/openSessions.ts",
    "settingsRoute.ts"
  ];

  for (const file of files) {
    const contents = source(file);
    expect(contents).not.toContain("location.assign(");
    expect(contents).not.toContain("location.href =");
    expect(contents).not.toContain('href="/sessions"');
  }

  expect(source("overlays/openSessions.ts")).toContain('window.open("/sessions", "_blank"');
  // /settings changes the address without leaving the document; the sessions
  // page is still the one path that opens a tab.
  expect(source("settingsRoute.ts")).toContain("history.pushState(");
  expect(source("settingsRoute.ts")).toContain("history.replaceState(");
});

/* -------------------------------------------------------------------------- */
/* The queue                                                                   */
/* -------------------------------------------------------------------------- */

/** The queued rows, as the reader sees them: ordinal and text. */
function queueRows(tree: ReactTestRenderer): string[] {
  return tree.root
    .findAllByProps({ "data-testid": "m1-queue-item" })
    .map((node) => visibleText(node).replace(/\s+/g, " ").trim());
}

function queueCaption(tree: ReactTestRenderer): string {
  return visibleText(tree.root.findByProps({ "data-testid": "m1-queue-caption" }))
    .replace(/\s+/g, " ")
    .trim();
}

function queueRemove(tree: ReactTestRenderer, ordinal: number): ReactTestInstance | undefined {
  return tree.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === `Remove queued message ${ordinal}`);
}

/**
 * A stream the test finishes by hand. Every call records the context it was
 * given, so the drain can be checked for order and for a complete transcript.
 */
function manualStream(): {
  streamChat: typeof streamM1Chat;
  contexts: { role: string; content: string }[][];
  finish: (index: number, text: string) => Promise<void>;
} {
  const contexts: { role: string; content: string }[][] = [];
  const pending: Array<(text: string) => void> = [];

  const streamChat: typeof streamM1Chat = (_client, context, model) => {
    contexts.push(
      context.map((message) => ({
        role: message.role,
        content: typeof message.content === "string" ? message.content : ""
      }))
    );
    return new Promise((resolve) => {
      pending.push((text) => resolve({ text, model }));
    });
  };

  return {
    streamChat,
    contexts,
    finish: async (index, text) => {
      await act(async () => {
        pending[index]?.(text);
        await Promise.resolve();
      });
      await settle();
    }
  };
}

test("a message typed while a reply streams is queued, then sent in order", async () => {
  const { streamChat, contexts, finish } = manualStream();
  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "First question");
  await settle();

  // Enter while the reply is arriving: the draft moves to the queue and is not
  // in the transcript, not stored, and not sent.
  await submit(root, "Second question");
  expect(queueRows(root)).toEqual(["1 Second question"]);
  expect(queueCaption(root)).toBe("1 message queued · sends in order after each reply");
  expect(messageLog(root)).not.toContain("Second question");
  expect(root.root.findByType("textarea").props.value).toBe("");
  expect(contexts).toHaveLength(1);

  await finish(0, "First reply");

  // The first reply completed, so the queue drained by itself, in order, with
  // the reply it was waiting for in the context. The leading system turn is
  // `buildContext`'s; the last three are this exchange.
  expect(contexts).toHaveLength(2);
  expect(contexts[1]?.slice(-3).map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "user"
  ]);
  expect(contexts[1]?.at(-2)?.content).toBe("First reply");
  expect(contexts[1]?.at(-1)?.content).toBe("Second question");
  expect(messageLog(root)).toContain("Second question");
  expect(queueRows(root)).toEqual([]);

  await finish(1, "Second reply");
  const transcript = messageLog(root);
  expect(transcript).toContain("First reply");
  expect(transcript).toContain("Second reply");
  expect(occurrences(transcript, "Second question")).toBe(1);
  root.unmount();
});

test("a message pulled right is quoted into the send, and the chip clears", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [recordWithDays("quoted", "Quoted", [localIso(0)])]);
  const contexts: { role: string; content: string }[][] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: async (_client, context, model) => {
      contexts.push(
        context.map((message) => ({
          role: message.role,
          content: typeof message.content === "string" ? message.content : ""
        }))
      );
      return { text: "reply", model };
    },
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  const prompt = root.root.findAll((node) => node.props["data-m1-turn"] === "user")[0]!;
  const quoted = prompt.props["data-quote-text"] as string;
  pullTurn(prompt);

  // The pull is a draft, not a message: it sits in the composer as a chip.
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-quote-chip" }))).toContain(quoted);
  expect(messageLog(root)).not.toContain(`> ${quoted}`);

  await submit(root, "why?");
  await settle();

  expect(contexts[0]?.at(-1)?.content).toBe(`> ${quoted}\n\nwhy?`);
  // The quote left with the message it was attached to.
  expect(root.root.findAllByProps({ "data-testid": "m1-quote-chip" })).toHaveLength(0);
  root.unmount();
});

test("a quote pulled while a reply streams rides into the queue and clears", async () => {
  const { streamChat, finish } = manualStream();
  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "First question");
  await settle();

  const prompt = root.root.findAll((node) => node.props["data-m1-turn"] === "user")[0]!;
  pullTurn(prompt);
  await submit(root, "Second question");

  // The queued row is what will leave, quote included, and the chip is spent.
  expect(queueRows(root)).toEqual(["1 > First question Second question"]);
  expect(root.root.findAllByProps({ "data-testid": "m1-quote-chip" })).toHaveLength(0);

  await finish(0, "First reply");
  root.unmount();
});

test("queued messages keep their order and can be removed before they send", async () => {
  const { streamChat, contexts, finish } = manualStream();
  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "First question");
  await settle();
  await submit(root, "Second question");
  await submit(root, "Third question");

  expect(queueRows(root)).toEqual(["1 Second question", "2 Third question"]);
  expect(queueCaption(root)).toBe("2 messages queued · sends in order after each reply");

  await act(async () => {
    queueRemove(root, 1)?.props.onClick();
  });

  // The list renumbers, so the order that will be sent is the order on screen.
  expect(queueRows(root)).toEqual(["1 Third question"]);
  expect(queueCaption(root)).toBe("1 message queued · sends in order after each reply");

  await finish(0, "First reply");
  expect(contexts).toHaveLength(2);
  expect(contexts[1]?.at(-1)?.content).toBe("Third question");
  root.unmount();
});

test("Stop pauses the queue instead of draining it, and Resume sends it", async () => {
  let emit!: (text: string) => void;
  const contexts: { role: string; content: string }[][] = [];
  let calls = 0;
  const streamChat: typeof streamM1Chat = (_client, context, model, options) => {
    calls += 1;
    contexts.push(
      context.map((message) => ({
        role: message.role,
        content: typeof message.content === "string" ? message.content : ""
      }))
    );
    return new Promise((resolve, reject) => {
      if (calls > 1) {
        resolve({ text: "Second reply", model });
        return;
      }
      emit = (delta) => options?.onDelta?.(delta);
      const fail = () => reject(new ChatFailure("aborted", "stopped"));
      if (options?.signal?.aborted) {
        fail();
        return;
      }
      options?.signal?.addEventListener("abort", fail, { once: true });
    });
  };

  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "First question");
  await settle();
  await act(async () => {
    emit("Half an answer");
  });
  await settle(60);
  await submit(root, "Second question");

  await act(async () => {
    button(root, "Stop generating")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  // Stop is a stop: the partial reply is kept, the queue is kept, and nothing
  // new is sent until the reader asks for it.
  expect(calls).toBe(1);
  expect(text(root)).toContain("Reply interrupted");
  expect(queueRows(root)).toEqual(["1 Second question"]);
  expect(queueCaption(root)).toBe("1 message queued · paused");
  expect(messageLog(root)).not.toContain("Second question");

  await act(async () => {
    button(root, "Send queued messages")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(calls).toBe(2);
  expect(contexts[1]?.at(-1)?.content).toBe("Second question");
  expect(messageLog(root)).toContain("Second question");
  expect(messageLog(root)).toContain("Second reply");
  expect(queueRows(root)).toEqual([]);
  root.unmount();
});

test("a queued message keeps the thinking level it was queued with", async () => {
  const levels: Array<string | undefined> = [];
  let emit!: (text: string) => void;
  let calls = 0;
  const streamChat: typeof streamM1Chat = (_client, _context, model, options) => {
    calls += 1;
    levels.push(options?.reasoningEffort);
    return new Promise((resolve, reject) => {
      if (calls > 1) {
        resolve({ text: "Second reply", model });
        return;
      }
      emit = (delta) => options?.onDelta?.(delta);
      const fail = () => reject(new ChatFailure("aborted", "stopped"));
      if (options?.signal?.aborted) {
        fail();
        return;
      }
      options?.signal?.addEventListener("abort", fail, { once: true });
    });
  };

  const root = await render({
    connect: async () => catalogConnection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  async function choose(label: string): Promise<void> {
    const trigger = root.root.findByProps({ "data-testid": "m1-thinking-picker-trigger" });
    await act(async () => {
      trigger.props.onClick();
    });
    const row = root.root
      .findAllByProps({ "data-testid": "m1-thinking-option" })
      .find((option) => visibleText(option).trim() === label);
    expect(row).toBeDefined();
    await act(async () => {
      row!.props.onClick();
      await Promise.resolve();
    });
    await settle();
  }

  await choose("High");
  await submit(root, "First question");
  await settle();
  await act(async () => {
    emit("Half an answer");
  });
  await settle(60);
  await submit(root, "Second question");

  await act(async () => {
    button(root, "Stop generating")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  // The queue is paused, so the control is usable again. The waiting text is
  // not: it still carries the level it was queued with.
  await choose("Low");
  await act(async () => {
    button(root, "Send queued messages")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  await submit(root, "Third question");
  await settle();

  expect(levels).toEqual(["high", "high", "low"]);
  root.unmount();
});

test("switching threads keeps a paused background queue with its own thread", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordAt("newer", localIso(0)),
    recordAt("older", localIso(3))
  ]);

  let emit!: (text: string) => void;
  const streamChat: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      emit = (delta) => options?.onDelta?.(delta);
      const fail = () => reject(new ChatFailure("aborted", "stopped"));
      if (options?.signal?.aborted) {
        fail();
        return;
      }
      options?.signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  expect(activeRowTitle(root)).toBe("newer");
  await submit(root, "First question");
  await settle();
  await act(async () => {
    emit("Half an answer");
  });
  await settle(60);
  await submit(root, "Second question");
  await act(async () => {
    button(root, "Stop generating")?.props.onClick();
    await Promise.resolve();
  });
  await settle();
  expect(queueRows(root)).toEqual(["1 Second question"]);

  await act(async () => {
    button(root, "Open thread older")?.props.onClick();
  });
  await settle();

  // The switch is allowed and the queue stays with the thread it was typed
  // into; the other thread's composer is empty and has no notice.
  expect(activeRowTitle(root)).toBe("older");
  expect(root.root.findAllByProps({ "data-testid": "m1-busy-notice" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-queue" })).toHaveLength(0);

  await act(async () => {
    button(root, "Open thread newer")?.props.onClick();
  });
  await settle();
  expect(activeRowTitle(root)).toBe("newer");
  expect(queueRows(root)).toEqual(["1 Second question"]);

  // Removing the queue still clears it from the thread it belongs to.
  await act(async () => {
    queueRemove(root, 1)?.props.onClick();
  });
  await act(async () => {
    button(root, "Open thread older")?.props.onClick();
  });
  await settle();
  expect(activeRowTitle(root)).toBe("older");
  expect(root.root.findAllByProps({ "data-testid": "m1-queue" })).toHaveLength(0);
  root.unmount();
});

test("a failed reply keeps the queue until the unanswered turn is discarded", async () => {
  let fail!: () => void;
  let calls = 0;
  const streamChat: typeof streamM1Chat = () => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      fail = () => reject(new ChatFailure("protocol", "Simulated malformed SSE frame"));
    });
  };

  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "First question");
  await settle();
  await submit(root, "Second question");
  expect(queueRows(root)).toEqual(["1 Second question"]);

  await act(async () => {
    fail();
    await Promise.resolve();
  });
  await settle();

  // The failure is in the transcript and the queue waits where it is: a paused
  // drain names its state instead of pretending to send.
  expect(text(root)).toContain("Simulated malformed SSE frame");
  expect(calls).toBe(1);
  expect(queueRows(root)).toEqual(["1 Second question"]);
  expect(queueCaption(root)).toBe("1 message queued · paused");

  await act(async () => {
    button(root, "Discard last turn")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  // The conversation is now empty, but the queued text is a draft: it survives
  // and becomes resumable instead of vanishing with the record.
  expect(queueRows(root)).toEqual(["1 Second question"]);
  expect(queueCaption(root)).toBe("1 message queued · paused");
  expect(button(root, "Send queued messages")).toBeDefined();
  expect(calls).toBe(1);
  root.unmount();
});

/**
 * A prompt with no reply is not a lock. The send takes the next turn at the
 * branch the saved prompt hangs from, so the failed text stays as another
 * version of that prompt and the field never has to be cleared first.
 */
test("a saved prompt does not lock the composer", async () => {
  let calls = 0;
  const streamChat: typeof streamM1Chat = async (client, context, model, options) => {
    calls += 1;
    if (calls === 1) throw new ChatFailure("protocol", "Simulated malformed SSE frame");
    return fixtureStream(client, context, model, options);
  };

  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: null
  });

  await submit(root, "First attempt");
  await settle();

  // The failed prompt is still the one that needs a decision, and its note
  // carries the reason. The field beside it is a send, not a dead control.
  await typeInto(root, "Second wording");
  const send = button(root, "Send message");
  expect(send?.props.disabled).toBe(false);

  await submit(root, "Second wording");
  await settle();

  expect(calls).toBe(2);
  expect(text(root)).toContain("Second wording");
  expect(text(root)).toContain("Fixture reply");
  // The prompt that got no reply is kept: it is a version of the same turn,
  // not something the send deleted on its way out.
  const nav = root.root.findAllByProps({ "data-testid": "m1-branch-nav" });
  expect(nav).toHaveLength(1);
  expect(nav[0]?.props["aria-label"]).toBe("2 versions of this prompt");
  root.unmount();
});

test("a restored prompt offers both ways out without a note", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [recordUnanswered("restored", "Still waiting")]);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  // The recovery is on the row itself. There is no attempt to explain, so the
  // transcript closers stay empty and the prompt never becomes a dead end.
  expect(root.root.findAllByProps({ "data-testid": "m1-turn-error" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(1);
  expect(button(root, "Retry last turn")).toBeDefined();
  expect(button(root, "Discard last turn")).toBeDefined();

  await typeInto(root, "A new direction");
  expect(button(root, "Send message")?.props.disabled).toBe(false);
  root.unmount();
});

test("a restored agent prompt can be run again", async () => {
  const { commands } = agentCommands({ running: true });
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [recordUnanswered("restored-agent", "Run it again")]);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    agent: agentFixture(commands, { source: fakeAgentSource().source }),
    now: () => NOW
  });
  await flushAgentWork();

  // Nothing failed in this session: the run is simply missing. The stored text
  // is enough to start it again, so the action is offered on the restored row.
  expect(hostButton(root, "Try again")).toBeDefined();
  expect(hostButton(root, "Discard")).toBeDefined();
  root.unmount();
});

/**
 * B16. A draft is what the user typed and has not sent: it belongs to the
 * conversation it was typed into, it is not stored anywhere, and it must not be
 * destroyed by anything that is not a send.
 */
test("a draft belongs to the conversation it was typed into", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordAt("alpha", localIso(0)),
    recordAt("beta", localIso(1))
  ]);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  expect(activeRowTitle(root)).toBe("alpha");
  await typeInto(root, "half-written thought");

  await act(async () => {
    button(root, "Open thread beta")?.props.onClick();
  });
  await settle();
  expect(activeRowTitle(root)).toBe("beta");
  // beta has no draft of its own, so the composer arrives empty rather than
  // carrying alpha's text into a conversation it was never meant for.
  expect(draftValue(root)).toBe("");

  await typeInto(root, "beta thought");
  await act(async () => {
    button(root, "Open thread alpha")?.props.onClick();
  });
  await settle();
  expect(draftValue(root)).toBe("half-written thought");

  // A draft is not a message: it is not in the transcript and it was never
  // written to the stored document.
  expect(messageLog(root)).not.toContain("half-written thought");
  expect(storage.snapshot()).not.toContain("half-written thought");
  root.unmount();
});

test("a draft survives a trust re-verification", async () => {
  // The panel is keyed on the verified connection, so a fresh attestation with a
  // new verified time is exactly the remount that used to discard the draft.
  const reverified = {
    ...connection,
    report: {
      ...fixtureReport,
      metadata: { verifiedAt: "2026-11-27T13:05:00.000Z", host: "inference.tinfoil.sh" }
    }
  } as unknown as M1Connection;

  let connects = 0;
  let textareas = 0;
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => {
          connects += 1;
          return connects === 1 ? connection : reverified;
        }}
        streamChat={fixtureStream}
        storage={null}
        conversationStorage={null}
      />,
      {
        createNodeMock: (element) => {
          if (element.type !== "textarea") return null;
          textareas += 1;
          return { focus: () => {}, style: {} };
        }
      }
    );
  });

  await typeInto(root, "still here");
  expect(draftValue(root)).toBe("still here");
  expect(textareas).toBe(1);

  await openSecurityDetails(root);
  await act(async () => {
    button(root, "Check again")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(connects).toBe(2);
  // The panel went with the connection and came back.
  expect(textareas).toBeGreaterThan(1);
  expect(draftValue(root)).toBe("still here");
  root.unmount();
});

test("a sent draft is not restored", async () => {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, [
    recordAt("alpha", localIso(0)),
    recordAt("beta", localIso(1))
  ]);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  await submit(root, "send-once");
  await settle();
  expect(messageLog(root)).toContain("send-once");
  expect(draftValue(root)).toBe("");

  await act(async () => {
    button(root, "Open thread beta")?.props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Open thread alpha")?.props.onClick();
  });
  await settle();
  expect(draftValue(root)).toBe("");
  // Once in the transcript, never again in the composer.
  expect(occurrences(messageLog(root), "send-once")).toBe(1);

  // The text was typed under the new-chat key before the conversation existed,
  // so that is the draft that had to be cleared too.
  await act(async () => {
    button(root, "New thread")?.props.onClick();
  });
  await settle();
  expect(draftValue(root)).toBe("");
  root.unmount();
});

test("a draft is kept for a bounded number of conversations, and says so", async () => {
  const storage = new MemoryStorage();
  const total = M1_MAX_KEPT_DRAFTS + 1;
  writeConversations(
    storage,
    TEST_USER,
    Array.from({ length: total }, (_, index) => recordAt(`draft-${index}`, localIso(0)))
  );

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage
  });

  for (let index = 0; index < total; index += 1) {
    await act(async () => {
      button(root, `Open thread draft-${index}`)?.props.onClick();
    });
    await settle();
    await typeInto(root, `text-${index}`);
  }

  // The newest draft is still there.
  expect(draftValue(root)).toBe(`text-${total - 1}`);

  // The oldest was pushed out to make room, and the loss is on screen rather
  // than discovered later.
  await act(async () => {
    button(root, "Open thread draft-0")?.props.onClick();
  });
  await settle();
  expect(draftValue(root)).toBe("");
  const notice = root.root.findByProps({ "data-testid": "m1-draft-notice" });
  expect(visibleText(notice)).toContain(`the draft in “draft-0” was discarded`);
  expect(visibleText(notice)).toContain(`${M1_MAX_KEPT_DRAFTS} most recently used conversations`);
  root.unmount();
});

/** A reply the model wrote, which is untrusted input: it carries a link. */
const MODEL_LINK = "https://cottage.ai@evil.test/guide?q=1";

const modelLinkStream: typeof streamM1Chat = async (_client, _context, model, options) => {
  options?.onRequestStarted?.();
  const text = `Read [the guide](${MODEL_LINK}) before you go.`;
  options?.onDelta?.(text);
  return { text, model };
};

/**
 * A `window` the link path can see. Only what this tree reads is present: the
 * page arguments the auth gate parses, the browser storage a legacy document
 * would use, and the popup call a model-authored link must not reach.
 */
function stubBrowserWindow(options: { storage?: Storage; open?: string[][] } = {}) {
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = {
    localStorage: options.storage,
    location: { search: "", href: "http://127.0.0.1:5173/" },
    history: { state: null, replaceState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    open: (...args: string[]) => {
      options.open?.push(args);
      return {};
    }
  };
  return () => {
    if (previous === undefined) Reflect.deleteProperty(globals, "window");
    else globals.window = previous;
  };
}

test("a reply's link asks for the exact host before anything opens", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: modelLinkStream,
    storage: null,
    conversationStorage: null
  });

  try {
    await submit(root, "Where is the guide?");
    await settle();

    const anchor = root.root.findAllByType("a").find((node) => node.props.href === MODEL_LINK);
    expect(anchor).toBeDefined();
    expect(anchor?.props.target).toBe("_blank");

    const opened: string[][] = [];
    const restoreWindow = stubBrowserWindow({ open: opened });
    try {
      await waitForPlatform();

      let prevented = 0;
      await act(async () => {
        anchor?.props.onClick({
          preventDefault: () => {
            prevented += 1;
          },
          currentTarget: null
        });
      });

      // One click is not an answer. Nothing has been opened, and the reader is
      // asked who they are about to visit.
      expect(prevented).toBe(1);
      expect(opened).toHaveLength(0);

      const destination = root.root.findByProps({ "data-testid": "m1-external-link-destination" });
      const said = visibleText(destination);
      expect(said).toContain("This link goes to");
      expect(said).toContain("evil.test");
      expect(said).toContain("outside this conversation");
      // The name in front of the @ is a credential the model wrote, not the
      // destination, so the question must not present it as one.
      expect(said).not.toContain("cottage.ai");

      // The whole address is shown underneath, because that is the string the
      // browser will dial.
      const address = root.root.findByProps({ "data-testid": "m1-external-link-address" });
      expect(visibleText(address).trim()).toBe(MODEL_LINK);
      expect(text(root)).toContain("Full address");

      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-external-link-open" }).props.onClick();
      });
      expect(opened).toEqual([[MODEL_LINK, "_blank", "noopener,noreferrer"]]);
    } finally {
      root.unmount();
      restoreWindow();
    }
  } finally {
    root.unmount();
  }
});

test("cancelling the question opens nothing, and Escape backs out of it", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: modelLinkStream,
    storage: null,
    conversationStorage: null
  });

  const opened: string[][] = [];
  const restoreWindow = stubBrowserWindow({ open: opened });
  try {
    await waitForPlatform();
    await submit(root, "Where is the guide?");
    await settle();

    const anchor = root.root.findAllByType("a").find((node) => node.props.href === MODEL_LINK);
    const click = async () => {
      await act(async () => {
        anchor?.props.onClick({ preventDefault: () => {}, currentTarget: null });
      });
    };

    await click();
    expect(root.root.findAllByProps({ "data-testid": "m1-external-link" })).toHaveLength(1);
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-external-link-cancel" }).props.onClick();
    });
    await settle(SURFACE_EXIT_MS);
    expect(root.root.findAllByProps({ "data-testid": "m1-external-link" })).toHaveLength(0);

    await click();
    await act(async () => {
      root.root
        .findByProps({ "data-testid": "m1-external-link-overlay" })
        .props.onKeyDown({ key: "Escape", preventDefault: () => {}, stopPropagation: () => {} });
    });
    await settle(SURFACE_EXIT_MS);
    expect(root.root.findAllByProps({ "data-testid": "m1-external-link" })).toHaveLength(0);

    // Neither answer opened anything.
    expect(opened).toHaveLength(0);
  } finally {
    root.unmount();
    await settle(0);
    restoreWindow();
  }
});

test("a chat with no injected storage keeps its transcript out of localStorage", async () => {
  const stored = new MemoryStorage();
  const restoreWindow = stubBrowserWindow({ storage: stored as unknown as Storage });

  try {
    const root = await render({
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null
      // `conversationStorage` deliberately omitted: there is no implicit
      // browser-storage default, so this transcript has nowhere to persist.
    });

    await submit(root, "Keep this in memory");
    await settle();

    expect(stored.snapshot()).toBe("");
    expect(text(root)).toContain("Not saved");
    root.unmount();
    await settle(0);
  } finally {
    restoreWindow();
  }
});

test("a model chosen for a new chat is the model the send names", async () => {
  const sent: string[] = [];
  const windows: Array<number | undefined> = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    windows.push(options?.contextWindow);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };

  const root = await render({
    billing: modelPolicyBilling("pro"),
    connect: async () => catalogConnection,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();

  const trigger = root.root.findByProps({ "data-testid": "m1-model-picker-trigger" });
  expect(trigger.props["aria-label"]).toContain("GPT-OSS 120B");

  await act(async () => {
    trigger.props.onClick();
  });
  await settle();

  const choice = root.root.findAllByProps({ "data-testid": "m1-model-option" })[1]!;
  await act(async () => {
    choice.props.onClick();
    await Promise.resolve();
  });
  await settle();

  await submit(root, "hello");
  await settle();

  expect(sent).toEqual(["deepseek-v4-1-flash"]);
  // The send carries the selected model's catalog window, not the default.
  expect(windows).toEqual([1_048_576]);
  expect(
    root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props["aria-label"]
  ).toContain("DeepSeek V4.1 Flash");
  root.unmount();
});

test("a thinking level chosen for a new chat is the level the send carries", async () => {
  const levels: Array<string | undefined> = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    levels.push(options?.reasoningEffort);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };

  const root = await render({
    connect: async () => catalogConnection,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();

  const trigger = root.root.findByProps({ "data-testid": "m1-thinking-picker-trigger" });
  expect(trigger.props["aria-label"]).toBe("Thinking: Auto. Change thinking level.");

  await act(async () => {
    trigger.props.onClick();
  });
  await settle();

  const high = root.root
    .findAllByProps({ "data-testid": "m1-thinking-option" })
    .find((row) => visibleText(row).trim() === "High");
  expect(high).toBeDefined();
  await act(async () => {
    high!.props.onClick();
    await Promise.resolve();
  });
  await settle();

  await submit(root, "hello");
  await settle();

  expect(levels).toEqual(["high"]);
  expect(
    root.root.findByProps({ "data-testid": "m1-thinking-picker-trigger" }).props["aria-label"]
  ).toBe("Thinking: High. Change thinking level.");
  root.unmount();
});

test("Auto sends no reasoning level at all", async () => {
  const levels: Array<string | undefined> = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    levels.push(options?.reasoningEffort);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };

  const root = await render({
    connect: async () => catalogConnection,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();

  await submit(root, "hello");
  await settle();

  expect(levels).toEqual([undefined]);
  root.unmount();
});

test("a failed catalog read leaves the default model usable and says so", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };
  const failing = {
    ...connection,
    client: {
      ...connection.client,
      fetch: async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/v1/models")) return new Response("{}", { status: 500 });
        return new Response("{}", { status: 200 });
      }
    }
  } as unknown as M1Connection;

  const root = await render({
    connect: async () => failing,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();

  const trigger = root.root.findByProps({ "data-testid": "m1-model-picker-trigger" });
  await act(async () => {
    trigger.props.onClick();
  });
  await settle();

  expect(text(root)).toContain("The model list couldn't be loaded.");
  await submit(root, "hello");
  await settle();

  expect(sent).toEqual(["gpt-oss-120b"]);
  root.unmount();
});

test("a stored model is the model a new chat sends after a reload", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };

  await withModelPreference("deepseek-v4-1-flash", async () => {
    const root = await render({
      billing: modelPolicyBilling("pro"),
      connect: async () => catalogConnection,
      streamChat,
      storage: null,
      conversationStorage: null
    });
    await settle();

    await submit(root, "hello");
    await settle();

    expect(sent).toEqual(["deepseek-v4-1-flash"]);
    root.unmount();
  });
});

test("a default the router no longer lists is replaced for the session, not written back", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };

  await withModelPreference("glm-5-3", async (values) => {
    const root = await render({
      billing: modelPolicyBilling("max"),
      connect: async () => catalogConnection,
      streamChat,
      storage: null,
      conversationStorage: null
    });
    await settle();

    expect(
      root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props["aria-label"]
    ).toContain("GPT-OSS 120B");
    await submit(root, "hello");
    await settle();

    expect(sent).toEqual(["gpt-oss-120b"]);
    // The reader's stored choice stays; only this session uses the served one.
    expect(JSON.parse(values.get(M1_MODEL_STORAGE_KEY) ?? "null")).toEqual({
      version: M1_MODEL_STORAGE_VERSION,
      modelId: "glm-5-3"
    });
    root.unmount();
  });
});

test("a failed catalog read still names the stored model that will answer", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };
  const failing = {
    ...connection,
    client: {
      ...connection.client,
      fetch: async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/v1/models")) return new Response("{}", { status: 500 });
        return new Response("{}", { status: 200 });
      }
    }
  } as unknown as M1Connection;

  await withModelPreference("deepseek-v4-1-flash", async () => {
    const root = await render({
      billing: modelPolicyBilling("pro"),
      connect: async () => failing,
      streamChat,
      storage: null,
      conversationStorage: null
    });
    await settle();

    const trigger = root.root.findByProps({ "data-testid": "m1-model-picker-trigger" });
    await act(async () => {
      trigger.props.onClick();
    });
    await settle();

    expect(text(root)).toContain("Cottage will use DeepSeek V4.1 Flash.");
    await submit(root, "hello");
    await settle();

    expect(sent).toEqual(["deepseek-v4-1-flash"]);
    root.unmount();
  });
});
test("a router that cannot be reached leaves the transcript readable and pauses sending", async () => {
  const root = await render({
    connect: async () => {
      throw new NetworkError("the router could not be reached");
    },
    storage: null,
    conversationStorage: null
  });

  const rendered = text(root);
  // A lost path is not a rejected attestation: the blocking screen stays off.
  expect(rendered).not.toContain("The server didn't pass the check.");
  expect(rendered).toContain("Security not checked yet");
  expect(rendered).toContain("Can't reach the AI service");
  expect(rendered).toContain(M1_START_COPY.hero);
  // One owner for the pause: the composer is disabled, not a second screen.
  expect(root.root.findByType("textarea").props.disabled).toBe(true);
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(1);
  root.unmount();
});

test("a local-only admission leaves the composer quiet", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    admission: { status: "retryable" },
    onRetrySync: () => {}
  });

  expect(root.root.findByType("textarea").props.disabled).toBe(false);
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(0);
  expect(text(root)).not.toContain("Not saving to your account until this device is approved");
  expect(button(root, "Retry")).toBeUndefined();
  root.unmount();
});

test("a replace-required admission offers a single-line action without retrying", async () => {
  const opened: number[] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    admission: { status: "blocked", reason: "replace-required" },
    onUseThisDevice: () => opened.push(1)
  });

  expect(root.root.findByType("textarea").props.disabled).toBe(false);
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(1);
  expect(text(root)).toContain("This device isn't saving to your account.");
  expect(button(root, "Retry")).toBeUndefined();
  await act(async () => {
    button(root, "Use this device for your account")?.props.onClick();
  });
  expect(opened).toEqual([1]);
  root.unmount();
});

test("the certificate bar owns the pause and admission does not double up", async () => {
  const copy: DeviceCertificateNoticeCopy = {
    title: "This device isn't linked",
    body: "Link this device again from a device you still control. Local chats stay readable here.",
    action: "relink",
    actionLabel: "Link again"
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    admission: { status: "blocked", reason: "quota-taken" },
    certificateNotice: { copy, onAction: () => {} },
    onRetrySync: () => {}
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(0);
  expect(text(root)).not.toContain("Sync is paused");
  const dismiss = root.root.findByProps({ "data-testid": "m1-cert-notice-dismiss" });
  await act(async () => {
    dismiss.props.onClick();
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-cert-notice" })).toHaveLength(0);
  root.unmount();
});

test("offline owns the pause and the admission notice does not double up", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    admission: { status: "blocked", reason: "quota-taken" },
    offline: true,
    onRetrySync: () => {}
  });

  expect(root.root.findByType("textarea").props.disabled).toBe(true);
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(1);
  const rendered = text(root);
  expect(rendered).toContain("Offline — you can read your chats");
  expect(rendered).not.toContain("Sync is paused");
  root.unmount();
});

test("a cached identity pauses sending and names the reason", async () => {
  const store: OfflineSessionStore = {
    read: async () => ({
      version: 1,
      userId: "user-1",
      savedAt: "2026-12-02T12:00:00.000Z"
    }),
    write: async () => {},
    clear: async () => {}
  };
  const root = await render({
    auth: signedInAuth({
      getSession: async () => {
        throw new AuthFailure("network");
      }
    }),
    offlineSession: store,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();

  expect(root.root.findByType("textarea").props.disabled).toBe(true);
  expect(text(root)).toContain("Sign-in couldn't be confirmed");
  expect(root.root.findAllByProps({ "data-testid": "m1-composer-notice" })).toHaveLength(1);
  root.unmount();
});

test("a rejected attestation stays blocking even when the platform is offline", async () => {
  const root = await render({
    connect: async () => {
      throw new AttestationError("the router's report did not verify");
    },
    offline: true,
    storage: null,
    conversationStorage: null
  });
  await settle();

  const rendered = text(root);
  expect(rendered).toContain("The server didn't pass the check.");
  expect(rendered).not.toContain("Can't reach the AI service");
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  root.unmount();
});

test("an offline start does not hide a changed digest", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, OTHER_DIGEST, PIN_TIME);

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    offline: true
  });
  await settle();

  expect(text(root)).toContain("This server's program changed.");
  expect(text(root)).not.toContain("Can't reach the AI service");
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  root.unmount();
});

/* ------------------------------------------------------------------------- *
 * Agent chat
 *
 * The desktop agent is wired through the same component a reader uses, with a
 * fake command seam and a fake event source. No Tauri runtime is involved.
 * ------------------------------------------------------------------------- */

const AGENT_CONVERSATION = "conversation-agent";
const AGENT_START = {
  sessionId: "ses_agent_watched",
  workspace: "/workspace/cottage-demo",
  tools: ["read", "bash"],
  model: "gpt-oss-120b"
} as const;
/** The session a start replaced: its run settles after the replacement's prompt. */
const AGENT_START_REPLACED_SESSION = "ses_agent_replaced";

interface AgentCalls {
  readonly start: Array<{
    conversationId: string;
    deviceTools?: readonly DeviceToolSpec[];
    workspaceRoot?: string;
    instructions?: string;
    model?: string;
    reasoning?: boolean;
    reasoningEffort?: string;
    reasoningEfforts?: readonly string[];
  }>;
  readonly prompt: Array<{
    conversationId: string;
    text: string;
    images?: readonly { readonly data: string; readonly mimeType: string }[];
  }>;
  readonly cancel: string[];
  readonly stop: string[];
  readonly consent: Array<{ conversationId: string; accepted: boolean }>;
  readonly permissionReply: Array<{
    conversationId: string;
    requestId: string;
    confirmed: boolean;
    remember: boolean;
  }>;
  readonly permissionModeSet: Array<{ conversationId: string; mode: string }>;
  status: number;
}

function agentCommands(
  options: {
    running?: boolean;
    consentRequired?: boolean;
    statusError?: boolean;
    /** The model the live session reports it runs, or null when idle. */
    model?: string | null;
    /** The level it reports it keeps, in the composer's spelling. */
    effort?: string | null;
    /** The saved approval mode the fake returns for a conversation. */
    permissionMode?: "ask" | "auto" | "full";
    /** Refusals for the first starts, by start index; later starts succeed. */
    startFailures?: readonly string[];
  } = {}
): { commands: AgentCommands; calls: AgentCalls } {
  const calls: AgentCalls = {
    start: [],
    prompt: [],
    cancel: [],
    stop: [],
    consent: [],
    permissionReply: [],
    permissionModeSet: [],
    status: 0
  };
  const startFailures = options.startFailures ?? [];
  const commands: AgentCommands = {
    async start(conversationId, options) {
      const startIndex = calls.start.length;
      // Record only the arguments the caller supplied, so a shell that passes
      // no manifest is distinguishable from one that passes an empty list.
      calls.start.push({
        conversationId,
        ...(options?.deviceTools === undefined ? {} : { deviceTools: options.deviceTools }),
        ...(options?.workspaceRoot === undefined || options.workspaceRoot === null
          ? {}
          : { workspaceRoot: options.workspaceRoot }),
        ...(options?.instructions === undefined ? {} : { instructions: options.instructions }),
        ...(options?.model === undefined ? {} : { model: options.model }),
        ...(options?.reasoning === undefined ? {} : { reasoning: options.reasoning }),
        ...(options?.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: options.reasoningEffort }),
        ...(options?.reasoningEfforts === undefined
          ? {}
          : { reasoningEfforts: options.reasoningEfforts })
      });
      const startFailure = startFailures[startIndex];
      if (startFailure !== undefined) throw startFailure;
      return { conversationId, ...AGENT_START, tools: [...AGENT_START.tools] };
    },
    async prompt(conversationId, text, images = []) {
      calls.prompt.push({
        conversationId,
        text,
        ...(images.length === 0 ? {} : { images: [...images] })
      });
    },
    async cancel(conversationId) {
      calls.cancel.push(conversationId);
    },
    async stop(conversationId) {
      calls.stop.push(conversationId);
    },
    async status() {
      calls.status += 1;
      if (options.statusError === true) throw new Error("agent offline");
      return {
        running: options.running ?? true,
        queued: false,
        consentRequired: options.consentRequired ?? false,
        model: options.model === undefined ? "gpt-oss-120b" : options.model,
        effort: options.effort === undefined ? "low" : options.effort
      };
    },
    async consent(conversationId, accepted) {
      calls.consent.push({ conversationId, accepted });
    },
    async permissionReply(conversationId, requestId, confirmed, remember) {
      calls.permissionReply.push({ conversationId, requestId, confirmed, remember });
    },
    async permissionModeGet() {
      return options.permissionMode ?? ("ask" as const);
    },
    async permissionModeSet(conversationId, mode) {
      calls.permissionModeSet.push({ conversationId, mode });
      return mode;
    },
    async grants() {
      return [];
    },
    async grantAdd() {},
    async grantRemove() {},
    async grantsClear() {}
  };
  return { commands, calls };
}

function fakeToolRow(overrides: Record<string, unknown> = {}): ToolCallRow {
  return {
    id: "tool-1",
    conversationId: AGENT_CONVERSATION,
    messageId: null,
    name: "read",
    status: "completed",
    input: { path: "notes.md" },
    output: "ok",
    startedAt: "2026-12-07T09:14:02.000Z",
    isDeleted: null,
    ...overrides
  } as unknown as ToolCallRow;
}

function fakeAgentEvolu(rows: readonly ToolCallRow[] = []): M1Evolu {
  return {
    async loadQuery() {
      return rows;
    },
    getQueryRows() {
      return rows;
    },
    subscribeQuery() {
      return () => () => {};
    }
  } as unknown as M1Evolu;
}

function agentFixture(
  commands: AgentCommands,
  options: {
    readonly realm?: M1ChatAgent["realm"];
    readonly deviceTools?: readonly DeviceToolSpec[];
    readonly evolu?: M1Evolu;
    readonly source?: AgentEventSource;
  } = {}
): M1ChatAgent {
  return {
    commands,
    realm: options.realm ?? "desktop",
    ...(options.deviceTools === undefined ? {} : { deviceTools: options.deviceTools }),
    evolu: options.evolu ?? fakeAgentEvolu(),
    ...(options.source === undefined ? {} : { source: options.source })
  };
}

/** Collects the channel handlers so a test can drive one live turn. */
function fakeAgentSource(): {
  source: AgentEventSource;
  channels: string[];
  emit: (channel: string, payload: unknown) => void;
} {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const channels: string[] = [];
  const source: AgentEventSource = {
    async listen(channel, handler) {
      channels.push(channel);
      const set = handlers.get(channel) ?? new Set();
      set.add(handler);
      handlers.set(channel, set);
      return () => {
        set.delete(handler);
      };
    }
  };
  return {
    source,
    channels,
    emit(channel, payload) {
      for (const handler of handlers.get(channel) ?? []) handler(payload);
    }
  };
}

function agentHistory(records: readonly ConversationRecord[]): M1ChatHistory {
  return {
    userId: "user-1",
    records,
    projects: [],
    status: "ready",
    error: null,
    notices: [],
    syncStatus: null,
    appendMessage: async () => {},
    branchConversation: async () => {},
    removeMessage: async () => {},
    deleteConversation: async () => {},
    createProject: async () => "",
    renameProject: async () => {},
    deleteProject: async () => {},
    clearAll: async () => {}
  };
}

function agentModeButton(root: ReactTestRenderer): ReactTestInstance | undefined {
  return root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Agent mode");
}

function hostButton(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root
    .findAllByType("button")
    .find((node) => visibleText(node).replace(/\s+/g, " ").trim() === label);
}

const AGENT_RECORD_MESSAGES = [
  {
    id: "agent-user-1",
    conversationId: AGENT_CONVERSATION,
    role: "user" as const,
    text: "What changed in the notes?",
    createdAt: "2026-12-07T09:13:00.000Z",
    deviceId: "device",
    status: "complete" as const
  },
  {
    id: "agent-assistant-1",
    conversationId: AGENT_CONVERSATION,
    role: "assistant" as const,
    text: "The notes are unchanged so far.",
    createdAt: "2026-12-07T09:13:01.000Z",
    deviceId: "device",
    status: "complete" as const
  }
];

function agentRecord(
  messages: readonly (typeof AGENT_RECORD_MESSAGES)[number][] = AGENT_RECORD_MESSAGES,
  model = "gpt-oss-120b"
): ConversationRecord {
  return {
    id: AGENT_CONVERSATION,
    title: "Agent chat",
    model,
    createdAt: "2026-12-07T09:12:00.000Z",
    messages: [...messages]
  };
}

test("the toolbar has no agent control when no agent is wired", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });

  expect(agentModeButton(root)).toBeUndefined();
  root.unmount();
});

test("the agent sends the stored prompt, not the stream", async () => {
  const { commands, calls } = agentCommands({ running: true });
  let streams = 0;
  const root = await render({
    connect: async () => connection,
    streamChat: async (_client, _context, model, options) => {
      streams += 1;
      options?.onDelta?.("Fixture reply");
      return { text: "Fixture reply", model };
    },
    storage: null,
    conversationStorage: null,
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Find the invoices");
  await settle();

  expect(streams).toBe(0);
  expect(calls.status).toBe(1);
  expect(calls.prompt).toEqual([{ conversationId: expect.any(String), text: "Find the invoices" }]);
  // The run is live, so the composer offers Stop.
  expect(root.root.findByProps({ "aria-label": "Stop generating" })).toBeDefined();
  root.unmount();
});

test("a build with no agent still streams on the ordinary chat path", async () => {
  let streams = 0;
  const root = await render({
    connect: async () => connection,
    streamChat: async (_client, _context, model) => {
      streams += 1;
      return { text: "Fixture reply", model };
    },
    storage: null,
    conversationStorage: null,
    now: () => NOW
  });

  await submit(root, "Hello there");
  await settle();

  expect(streams).toBe(1);
  root.unmount();
});

test("the toolbar draws no agent control", async () => {
  const { commands } = agentCommands();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    agent: agentFixture(commands)
  });

  expect(
    root.root.findAllByType("button").find((node) => node.props["aria-label"] === "Agent mode")
  ).toBeUndefined();
  root.unmount();
});

test("the first send starts and consents without asking anything", async () => {
  const storage = new MemoryStorage();
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Read the board pack");
  await settle();

  // No setup question, no workspace or model confirmation: the send is the
  // whole of it.
  expect(text(root)).not.toContain("Allow tools");
  expect(text(root)).not.toContain("in this chat?");
  expect(calls.start).toHaveLength(1);
  // The shell hands no manifest at all: not an empty list, no key.
  expect(calls.start[0]).not.toHaveProperty("deviceTools");
  // The app's own instruction is what a chat outside a project appends.
  expect(calls.start[0]?.instructions).toContain("App instructions:");
  expect(calls.start[0]?.instructions).not.toContain("Project instructions:");
  expect(calls.consent).toEqual([{ conversationId: expect.any(String), accepted: true }]);
  expect(calls.prompt).toEqual([
    { conversationId: expect.any(String), text: "Read the board pack" }
  ]);
  // The send writes no consent record: there is no grant, and nothing reads a
  // key the product no longer has.
  expect(storage.getItem("cottage.m1.agent.consent.v1")).toBeNull();
  root.unmount();
});

test("the composer loads the conversation's saved approval mode and saves a change", async () => {
  const { commands, calls } = agentCommands({ running: false, permissionMode: "auto" });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands),
    now: () => NOW
  });
  await settle();

  const trigger = () => root.root.findByProps({ "data-testid": "m1-permission-picker-trigger" });
  expect(trigger().props["aria-label"]).toBe("Approval mode: Auto. Change approval mode.");

  await act(async () => {
    trigger().props.onClick();
  });
  await act(async () => {
    await root.root.findByProps({ "data-testid": "m1-permission-option-full" }).props.onClick();
  });

  expect(calls.permissionModeSet).toEqual([{ conversationId: AGENT_CONVERSATION, mode: "full" }]);
  expect(trigger().props["aria-label"]).toBe("Approval mode: Full. Change approval mode.");
  root.unmount();
});

test("a mode picked on a new chat does not overwrite an opened thread", async () => {
  const { commands, calls } = agentCommands({ running: false, permissionMode: "full" });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands),
    now: () => NOW
  });
  await settle();

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-new-chat" }).props.onClick();
  });
  const trigger = () => root.root.findByProps({ "data-testid": "m1-permission-picker-trigger" });
  expect(trigger().props["aria-label"]).toContain("Ask");

  await act(async () => {
    trigger().props.onClick();
  });
  await act(async () => {
    await root.root.findByProps({ "data-testid": "m1-permission-option-auto" }).props.onClick();
  });
  expect(trigger().props["aria-label"]).toContain("Auto");
  expect(calls.permissionModeSet).toEqual([]);

  await act(async () => {
    rows(root)[0]!.props.onClick();
  });
  await settle();
  expect(calls.permissionModeSet).toEqual([]);
  expect(trigger().props["aria-label"]).toContain("Full");
  root.unmount();
});

test("the shell switch in the composer toggles the live preference", async () => {
  const { commands } = agentCommands();
  let sets = 0;
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture({
      ...commands,
      localBashGet: async () => true,
      localBashSet: async (enabled) => {
        sets += 1;
        return enabled;
      }
    }),
    now: () => NOW
  });
  await settle();

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-permission-picker-trigger" }).props.onClick();
  });
  const shellSwitch = () => root.root.findByProps({ "data-testid": "m1-permission-shell-switch" });
  expect(shellSwitch().props["aria-checked"]).toBe(true);
  await act(async () => {
    await shellSwitch().props.onClick();
  });
  await settle();
  expect(sets).toBe(1);
  expect(
    root.root.findByProps({ "data-testid": "m1-permission-shell-switch" }).props["aria-checked"]
  ).toBe(false);
  root.unmount();
});

test("the agent runs the conversation's model with its lowest advertised effort", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Read the board pack");
  await settle();

  // The model is the conversation's, not an anonymous build default, and the
  // tiers travel with it so the runtime never names one the catalog omits.
  expect(calls.start[0]?.model).toBe("gpt-oss-120b");
  expect(calls.start[0]?.reasoningEfforts).toEqual(["high", "medium", "low"]);
  // The flag says the effort may be sent at all, so the runtime does not treat
  // this entry as one with no reasoning control.
  expect(calls.start[0]?.reasoning).toBe(true);
  // Auto asks for the lowest tier: a reasoning model must not spend the whole
  // reply budget before it writes anything.
  expect(calls.start[0]?.reasoningEffort).toBe("low");
  root.unmount();
});

test("the agent asks for the conversation's own model", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    billing: modelPolicyBilling("max"),
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord(AGENT_RECORD_MESSAGES, "glm-5-3")]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Read the board pack");
  await settle();

  expect(calls.start[0]?.model).toBe("glm-5-3");
  // A model the catalog gives no reasoning control carries no effort at all,
  // and no flag claiming one may be sent.
  expect(calls.start[0]).not.toHaveProperty("reasoning");
  expect(calls.start[0]).not.toHaveProperty("reasoningEffort");
  expect(calls.start[0]).not.toHaveProperty("reasoningEfforts");
  root.unmount();
});

test("a live session on another model is replaced before the turn is sent", async () => {
  // The status reports the session's own model, so the composer can see that
  // the reply would come from a model it no longer shows.
  const { commands, calls } = agentCommands({ running: true, model: "glm-5-3", effort: null });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Read the board pack");
  await settle();

  // The start is sent even though a run is live, so the old model's request is
  // not carried into this turn.
  expect(calls.start).toHaveLength(1);
  expect(calls.start[0]?.model).toBe("gpt-oss-120b");
  expect(calls.start[0]?.reasoningEffort).toBe("low");
  expect(calls.prompt).toHaveLength(1);
  // The run that was answering stopped with the session, and the note says why
  // instead of letting the reply vanish.
  expect(text(root)).toContain("The model changed");
  root.unmount();
});

test("a stale settle from the session a start replaced neither ends the new run nor drops its note", async () => {
  // The status reports another model, so this turn replaces the live session
  // before it prompts.
  const { commands, calls } = agentCommands({ running: true, model: "glm-5-3", effort: null });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });

  await submit(root, "Read the board pack");
  await settle();
  expect(calls.start).toHaveLength(1);
  expect(calls.prompt).toHaveLength(1);
  expect(text(root)).toContain("The model changed");

  // The replaced session's run unwinds now, after the replacement was
  // prompted. Its settle names that session, not the one answering.
  await act(async () => {
    source.emit("agent://settled", {
      conversationId: AGENT_CONVERSATION,
      sessionId: AGENT_START_REPLACED_SESSION,
      aborted: true
    });
  });
  await settle();

  // The reason survives, the generic stop copy never appears, and the run is
  // still live rather than handed off.
  expect(text(root)).toContain("The model changed");
  expect(text(root)).not.toContain("The reply is saved as far as it got.");
  expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(1);

  // And it really does stream: the replacement's reply paints as it arrives.
  await act(async () => {
    source.emit("agent://delta", {
      conversationId: AGENT_CONVERSATION,
      text: "The board pack is ready."
    });
  });
  await settle();
  expect(messageLog(root)).toContain("The board pack is ready.");
  root.unmount();
});

test("a stale failure from the session a start replaced neither ends the new run nor drops its note", async () => {
  // The status reports another model, so this turn replaces the live session
  // before it prompts.
  const { commands, calls } = agentCommands({ running: true, model: "glm-5-3", effort: null });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });

  await submit(root, "Read the board pack");
  await settle();
  expect(calls.start).toHaveLength(1);
  expect(calls.prompt).toHaveLength(1);
  expect(text(root)).toContain("The model changed");

  // The replaced session's run unwinds now, with the provider failure that was
  // waiting on its retry. It names that session, not the one answering.
  await act(async () => {
    source.emit("agent://error", {
      conversationId: AGENT_CONVERSATION,
      sessionId: AGENT_START_REPLACED_SESSION,
      code: "agent-provider-unavailable",
      message: "the provider did not answer"
    });
  });
  await settle();

  // The reason survives, the failure copy never appears, and the run is still
  // live rather than ended.
  expect(text(root)).toContain("The model changed");
  expect(text(root)).not.toContain("Cottage's AI service couldn't be reached.");
  expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(1);

  // And it really does stream: the replacement's reply paints as it arrives.
  await act(async () => {
    source.emit("agent://delta", {
      conversationId: AGENT_CONVERSATION,
      text: "The board pack is ready."
    });
  });
  await settle();
  expect(messageLog(root)).toContain("The board pack is ready.");
  root.unmount();
});

test("a failure inside the run being watched still reaches the person", async () => {
  // A start names the session answering, as every start does.
  const { commands, calls } = agentCommands({ running: false });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await flushAgentWork();

  await submit(root, "Read the board pack");
  await settle();
  expect(calls.start).toHaveLength(1);
  expect(calls.prompt).toHaveLength(1);
  const conversationId = calls.prompt[0]?.conversationId ?? "";
  expect(conversationId).not.toBe("");

  await act(async () => {
    source.emit("agent://error", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      code: "agent-run-failed",
      message: "the run produced no reply"
    });
  });
  await settle();

  expect(text(root)).toContain("Cottage stopped unexpectedly.");
  expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);
  expect(hostButton(root, "Try again")).toBeDefined();
  root.unmount();
});

test("a chosen effort reaches the agent start", async () => {
  await withThinkingPreference("high", async () => {
    const { commands, calls } = agentCommands({ running: false });
    const root = await render({
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null,
      history: agentHistory([agentRecord()]),
      agent: agentFixture(commands),
      now: () => NOW
    });

    await submit(root, "Read the board pack");
    await settle();

    expect(calls.start[0]?.reasoningEffort).toBe("high");
    root.unmount();
  });
});

/*
 * The manifests each phone hands `agent_start`, written out rather than read
 * from `deviceToolsForAgent`. A fixture derived from the production helper
 * would make "iOS has no volume tool" true by construction; these lists are the
 * specification the helper has to meet.
 */
const IOS_DEVICE_TOOL_IDS = [
  "alarm_set",
  "timer_start",
  "call_place",
  "message_compose",
  "email_compose",
  "contact_find",
  "calendar_create",
  "calendar_agenda",
  "navigate",
  "share_text",
  "clipboard_read",
  "clipboard_write",
  "flashlight_set",
  "brightness_set",
  "device_status",
  "time_now",
  "note_save",
  "note_list",
  "payment_upi"
] as const;

const ANDROID_DEVICE_TOOL_IDS = [
  "alarm_set",
  "timer_start",
  "call_place",
  "message_compose",
  "email_compose",
  "contact_find",
  "calendar_create",
  "calendar_agenda",
  "navigate",
  "share_text",
  "clipboard_read",
  "clipboard_write",
  "flashlight_set",
  "volume_set",
  "brightness_set",
  "device_status",
  "time_now",
  "location_current",
  "note_save",
  "note_list",
  "payment_upi"
] as const;

function deviceToolSpecs(ids: readonly string[]): DeviceToolSpec[] {
  return ids.map((id) => {
    const spec = DEVICE_TOOLS.find((tool) => tool.id === id);
    if (spec === undefined) throw new Error(`no device tool named ${id}`);
    return spec;
  });
}

test("an iPhone starts the agent without the volume tool", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    agent: agentFixture(commands, {
      realm: "ios",
      deviceTools: deviceToolSpecs(IOS_DEVICE_TOOL_IDS)
    }),
    now: () => NOW
  });

  await submit(root, "Set a timer for ten minutes");
  await settle();

  const sent = (calls.start[0]?.deviceTools ?? []).map((tool) => tool.id);
  expect(sent).toEqual([...IOS_DEVICE_TOOL_IDS]);
  expect(sent).not.toContain("volume_set");
  root.unmount();
});

test("an Android phone starts the agent with the volume tool", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    agent: agentFixture(commands, {
      realm: "android",
      deviceTools: deviceToolSpecs(ANDROID_DEVICE_TOOL_IDS)
    }),
    now: () => NOW
  });

  await submit(root, "Turn the volume down to a quarter");
  await settle();

  const sent = (calls.start[0]?.deviceTools ?? []).map((tool) => tool.id);
  expect(sent).toEqual([...ANDROID_DEVICE_TOOL_IDS]);
  expect(sent).toContain("volume_set");
  root.unmount();
});

test("a phone shell subscribes to every live run channel", async () => {
  const { commands } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, {
      realm: "android",
      deviceTools: deviceToolsForAgent("android"),
      source: source.source
    }),
    now: () => NOW
  });
  await settle();

  // The same channels the desk listens to; a phone only differs in the tools
  // it hands the start call, not in the events that come back. The notice
  // channel is separate from the live-run set, so compare as a set.
  expect([...source.channels].sort()).toEqual(
    [
      "agent://delta",
      "agent://thinking",
      "agent://message",
      "agent://tool",
      "agent://permission",
      "agent://settled",
      "agent://error",
      "agent://notice",
      "agent://receipt"
    ].sort()
  );
  root.unmount();
});

test("a runtime notice is shown above the chat and dismissed", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await submit(root, "Build the pack");
  await settle();
  const conversationId = calls.prompt[0]?.conversationId;
  expect(conversationId).toBe(AGENT_CONVERSATION);

  await act(async () => {
    source.emit("agent://notice", {
      conversationId,
      message: "Bash is unavailable: no sandbox backend is available",
      level: "warning"
    });
  });
  await settle();
  expect(text(root)).toContain("Bash is unavailable: no sandbox backend is available");

  // Another conversation's notice is not this chat's news.
  await act(async () => {
    source.emit("agent://notice", {
      conversationId: "conversation-other",
      message: "A different conversation's warning",
      level: "warning"
    });
  });
  await settle();
  expect(text(root)).not.toContain("A different conversation's warning");

  await act(async () => {
    hostButton(root, "Dismiss")?.props.onClick();
  });
  await settle();
  expect(text(root)).not.toContain("Bash is unavailable");
  root.unmount();
});

test("a shell receipt row shows the command, decision, backend, and exit", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await submit(root, "Build the pack");
  await settle();
  const conversationId = calls.prompt[0]?.conversationId;
  expect(conversationId).toBe(AGENT_CONVERSATION);

  const receipt = (overrides: Record<string, unknown> = {}) => ({
    conversationId,
    receipt: {
      command: "npm run build",
      cwd: "/work",
      decision: "allow",
      matchedRule: "allow-npm",
      sandboxKind: "seatbelt",
      filesystemOnly: false,
      exitCode: 0,
      durationMs: 42,
      truncated: false,
      cancelled: false,
      ...overrides
    }
  });

  await act(async () => {
    source.emit("agent://receipt", receipt());
  });
  await settle();
  const allowed = root.root.findByProps({ "data-testid": "m1-agent-receipt" });
  expect(visibleText(allowed)).toContain("npm run build");
  expect(visibleText(allowed)).toContain("allowed");
  expect(visibleText(allowed)).toContain("allow-npm");
  expect(visibleText(allowed)).toContain("seatbelt");
  expect(visibleText(allowed)).toContain("exit 0");
  expect(visibleText(allowed)).toContain("42 ms");
  expect(allowed.findAllByType("p")[0]?.props.className).toContain("text-m1-ink-2");

  // A remote receipt names the host that ran it.
  await act(async () => {
    source.emit("agent://receipt", { ...receipt(), remoteAlias: "studio" });
  });
  await settle();
  const remote = root.root.findByProps({ "data-testid": "m1-agent-receipt" });
  expect(visibleText(remote)).toContain("remote studio");

  // A denial takes the error style, even though no process ran.
  await act(async () => {
    source.emit(
      "agent://receipt",
      receipt({
        command: "rm -rf /",
        decision: "denied",
        matchedRule: "deny-rm-root",
        exitCode: null
      })
    );
  });
  await settle();
  const denied = root.root.findByProps({ "data-testid": "m1-agent-receipt" });
  expect(visibleText(denied)).toContain("denied");
  expect(visibleText(denied)).toContain("deny-rm-root");
  expect(visibleText(denied)).toContain("no exit");
  expect(denied.findAllByType("p")[0]?.props.className).toContain("text-m1-danger");

  // A runner error is an error too.
  await act(async () => {
    source.emit(
      "agent://receipt",
      receipt({ command: "false", decision: "error", matchedRule: null, exitCode: null })
    );
  });
  await settle();
  const failed = root.root.findByProps({ "data-testid": "m1-agent-receipt" });
  expect(visibleText(failed)).toContain("error");
  expect(visibleText(failed)).toContain("no rule");
  expect(failed.findAllByType("p")[0]?.props.className).toContain("text-m1-danger");

  // Another conversation's receipt is not this chat's news.
  await act(async () => {
    source.emit("agent://receipt", {
      ...receipt({ command: "echo other" }),
      conversationId: "conversation-other"
    });
  });
  await settle();
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-agent-receipt" }))).not.toContain(
    "echo other"
  );

  await act(async () => {
    hostButton(root, "Dismiss")?.props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-agent-receipt" })).toHaveLength(0);
  root.unmount();
});

test("a long command is cut between code points, not inside an emoji", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await submit(root, "Build the pack");
  await settle();
  const conversationId = calls.prompt[0]?.conversationId;

  // The emoji is the 79th code point, so a UTF-16 cut at 79 would split it.
  const command = `${"a".repeat(78)}😀${"b".repeat(10)}`;
  await act(async () => {
    source.emit("agent://receipt", {
      conversationId,
      receipt: {
        command,
        cwd: "/work",
        decision: "allow",
        matchedRule: null,
        sandboxKind: "seatbelt",
        filesystemOnly: false,
        exitCode: 0,
        durationMs: 1,
        truncated: false,
        cancelled: false
      }
    });
  });
  await settle();

  const label = visibleText(root.root.findByProps({ "data-testid": "m1-agent-receipt" }));
  expect(label).toContain(`${"a".repeat(78)}😀…`);
  expect(label).not.toContain("bbb");
  expect([...label].every((point) => point.codePointAt(0)! <= 0x10ffff)).toBe(true);
  root.unmount();
});

test("a remote receipt renders in the same row and can be dismissed", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "List the pilot folder");
  await settle();
  const conversationId = remoteCalls.prompt[0]?.conversationId;
  expect(conversationId).toBe(AGENT_CONVERSATION);

  // The daemon's receipt, after the attach client rewrote the session id to
  // this app conversation. Nothing else in the row is special-cased.
  await act(async () => {
    source.emit("agent://receipt", {
      conversationId,
      receipt: {
        command: "ls -la",
        cwd: REMOTE_PATH,
        decision: "askApproved",
        matchedRule: null,
        sandboxKind: "bwrap",
        filesystemOnly: false,
        exitCode: 0,
        durationMs: 12,
        truncated: false,
        cancelled: false
      }
    });
  });
  await settle();
  const row = root.root.findByProps({ "data-testid": "m1-agent-receipt" });
  expect(visibleText(row)).toContain("ls -la");
  expect(visibleText(row)).toContain("approved");
  expect(visibleText(row)).toContain("bwrap");
  expect(visibleText(row)).toContain("exit 0");

  await act(async () => {
    hostButton(root, "Dismiss")?.props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-agent-receipt" })).toHaveLength(0);
  root.unmount();
});

test("a remote chat opens its command rules from the header, and a local chat keeps its own", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands({
    rules: [
      {
        id: "rule-1",
        pattern: "git status",
        effect: "allow",
        note: null,
        createdAt: "2026-12-01T10:00:00.000Z"
      }
    ]
  });

  // A local chat never grows the control: the rules belong to a host.
  const local = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: new MemoryStorage(),
    conversationStorage: null,
    agent: agentFixture(commands),
    now: () => NOW
  });
  await settle();
  expect(local.root.findAllByProps({ "data-testid": "m1-open-rules" })).toHaveLength(0);
  await act(async () => local.unmount());

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands), remote },
    now: () => NOW
  });
  await settle();

  const control = root.root.findByProps({ "data-testid": "m1-open-rules" });
  expect(control.props["aria-label"]).toBe("Remote command rules");
  // Nothing is asked until the control is used.
  expect(remoteCalls.rulesList).toHaveLength(0);
  await act(async () => {
    control.props.onClick();
  });
  await settle();

  // Opening is what reads the rules; nothing was asked before the click.
  expect(remoteCalls.rulesList).toEqual([AGENT_CONVERSATION]);
  const rows = root.root.findAllByProps({ "data-testid": "m1-remote-rule" });
  expect(rows).toHaveLength(1);
  expect(visibleText(rows[0]!)).toContain("git status");

  await act(async () => root.unmount());
});

test("closing the rules sheet returns focus to its header control", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote } = fakeRemoteCommands();
  const focused: string[] = [];
  const active: { current: FocusNode | null } = { current: null };
  const nodes = focusNodes(focused, active);

  const root = await renderWithFocus(
    {
      connect: async () => connection,
      streamChat: fixtureStream,
      storage,
      conversationStorage: null,
      history,
      agent: { ...agentFixture(commands), remote },
      now: () => NOW
    },
    nodes
  );
  await settle();

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-open-rules" }).props.onClick();
  });
  await settle();
  expect(
    root.root.findAllByProps({ "data-testid": "m1-remote-rules-sheet" }).length
  ).toBeGreaterThan(0);

  await act(async () => {
    root.root.findByProps({ "aria-label": "Close" }).props.onClick();
  });
  await settle();

  expect(focused).toContain("m1-open-rules");
  await act(async () => root.unmount());
});

test("a rejected start shows the fixed note and clears in-flight", async () => {
  const { commands, calls } = agentCommands({ statusError: true });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Try the agent");
  await settle();

  expect(text(root)).toContain("Cottage couldn't start. Check the connection and try again.");
  expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);
  expect(calls.prompt).toHaveLength(0);
  root.unmount();
});

test("each permission answer carries its own remember value", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });

  await submit(root, "Build the pack");
  await settle();
  const conversationId = calls.prompt[0]?.conversationId;
  expect(conversationId).toBe(AGENT_CONVERSATION);

  const permission = (requestId: string) => ({
    conversationId: AGENT_CONVERSATION,
    requestId,
    toolName: "bash",
    summary: "Run npm run build in the project folder.",
    timeoutMs: 12_000,
    deviceTool: true,
    canRemember: true
  });

  // This request only.
  await act(async () => {
    source.emit("agent://permission", permission("request-1"));
  });
  await settle();
  await act(async () => {
    hostButton(root, "Once")?.props.onClick();
  });
  await settle();
  expect(calls.permissionReply).toEqual([
    { conversationId, requestId: "request-1", confirmed: true, remember: false }
  ]);

  // The next ask is a new card with the same two answers; this one is for the
  // device, so the reply carries the grant.
  await act(async () => {
    source.emit("agent://permission", permission("request-2"));
  });
  await settle();
  await act(async () => {
    hostButton(root, "Always")?.props.onClick();
  });
  await settle();
  expect(calls.permissionReply[1]).toEqual({
    conversationId,
    requestId: "request-2",
    confirmed: true,
    remember: true
  });

  // Deny never remembers.
  await act(async () => {
    source.emit("agent://permission", permission("request-3"));
  });
  await settle();
  await act(async () => {
    hostButton(root, "Deny")?.props.onClick();
  });
  await settle();
  expect(calls.permissionReply[2]).toEqual({
    conversationId,
    requestId: "request-3",
    confirmed: false,
    remember: false
  });
  root.unmount();
});

test("a full device list says the answer was approved once only", async () => {
  const { commands, calls } = agentCommands({ running: true });
  // The runtime answers the tool and then reports that the device list refused
  // one more name.
  commands.permissionReply = async (conversationId, requestId, confirmed, remember) => {
    calls.permissionReply.push({ conversationId, requestId, confirmed, remember });
    throw "agent-grants-full";
  };
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });

  await submit(root, "Build the pack");
  await settle();
  await act(async () => {
    source.emit("agent://permission", {
      conversationId: AGENT_CONVERSATION,
      requestId: "request-full",
      toolName: "bash",
      summary: "Run npm run build in the project folder.",
      timeoutMs: 12_000,
      deviceTool: true,
      canRemember: true
    });
  });
  await settle();
  await act(async () => {
    hostButton(root, "Always")?.props.onClick();
  });
  await settle();

  // The tool ran, so the card goes; the sentence says what the device did.
  expect(hostButton(root, "Always")).toBeUndefined();
  expect(text(root)).toContain("Approved once");
  expect(text(root)).toContain(
    "This device already allows the most tools it can, so this one is approved once only."
  );
  expect(text(root)).not.toContain("The answer didn't reach Cottage.");
  root.unmount();
});

test("Stop cancels the agent run as well as the local stream", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Keep going");
  await settle();
  expect(calls.prompt).toHaveLength(1);

  await act(async () => {
    root.root.findByProps({ "aria-label": "Stop generating" }).props.onClick();
  });
  await settle();

  expect(calls.cancel).toEqual([expect.any(String)]);
  root.unmount();
});

test("a live delta gives way to the stored reply without a duplicate trace", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  // The writer stores the reply under the id it derives from the Pi message id,
  // and the card names that row; the live turn has to look it up the same way.
  const liveRowId = agentMessageRowId(AGENT_CONVERSATION, "agent-assistant-live");
  const evolu = fakeAgentEvolu([
    fakeToolRow({ id: "tool-agent-1", messageId: liveRowId, status: "completed" })
  ]);
  const agent = agentFixture(commands, { evolu, source: source.source });
  const record = agentRecord();
  // Stable ports and clock: a new identity re-verifies the router and remounts
  // the panel, which would discard the live turn this test is watching.
  const auth = signedInAuth();
  const connectFixture = async () => connection;
  const clock = () => NOW;
  const chat = async () => {
    throw new Error("agent mode must not use the chat stream");
  };
  const element = (records: readonly ConversationRecord[]): ReactElement => (
    <M1Chat
      auth={auth}
      connect={connectFixture}
      streamChat={chat}
      storage={null}
      conversationStorage={null}
      history={agentHistory(records)}
      agent={agent}
      now={clock}
    />
  );

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element([record]));
  });
  await settle();

  await submit(root, "Read the notes again");
  await settle();
  expect(calls.prompt).toHaveLength(1);

  await act(async () => {
    source.emit("agent://delta", {
      conversationId: AGENT_CONVERSATION,
      text: "Reading "
    });
  });
  expect(messageLog(root)).toContain("Reading");

  await act(async () => {
    source.emit("agent://message", {
      conversationId: AGENT_CONVERSATION,
      messageId: "agent-assistant-live",
      role: "assistant",
      text: "Reading the notes",
      createdAt: "2026-12-07T09:14:03.000Z"
    });
  });
  await settle();
  // The live turn still owns the text; its trace comes from the stored row.
  expect(occurrences(messageLog(root), "Opened a file")).toBe(1);

  const stored = {
    id: liveRowId,
    conversationId: AGENT_CONVERSATION,
    role: "assistant" as const,
    text: "Reading the notes",
    createdAt: "2026-12-07T09:14:03.000Z",
    deviceId: "device",
    status: "complete" as const
  };
  await act(async () => {
    root.update(element([agentRecord([...AGENT_RECORD_MESSAGES, stored])]));
  });
  await settle();

  expect(occurrences(messageLog(root), "Reading the notes")).toBe(1);
  expect(occurrences(messageLog(root), "Opened a file")).toBe(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);
  root.unmount();
});

test("a message event and its stored row paint one assistant turn, before settled", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const agent = agentFixture(commands, { source: source.source });
  const record = agentRecord();
  // Stable ports and clock, so the panel keeps its live state across the record
  // update this test drives.
  const auth = signedInAuth();
  const connectFixture = async () => connection;
  const clock = () => NOW;
  const chat = async () => {
    throw new Error("agent mode must not use the chat stream");
  };
  const element = (records: readonly ConversationRecord[]): ReactElement => (
    <M1Chat
      auth={auth}
      connect={connectFixture}
      streamChat={chat}
      storage={null}
      conversationStorage={null}
      history={agentHistory(records)}
      agent={agent}
      now={clock}
    />
  );

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element([record]));
  });
  await settle();

  await submit(root, "Look again");
  await settle();
  expect(calls.prompt).toHaveLength(1);

  await act(async () => {
    source.emit("agent://delta", { conversationId: AGENT_CONVERSATION, text: "Nothing moved " });
  });
  await act(async () => {
    source.emit("agent://message", {
      conversationId: AGENT_CONVERSATION,
      messageId: "agent-assistant-live",
      role: "assistant",
      text: "Nothing moved in the notes",
      createdAt: "2026-12-07T09:14:05.000Z"
    });
  });
  await settle();
  // No row yet: the live copy is the only turn with this text. The log holds
  // the record's earlier answer and this one.
  expect(assistantTurns(root)).toHaveLength(2);
  expect(messageLog(root)).toContain("Nothing moved in the notes");

  const storedRowId = agentMessageRowId(AGENT_CONVERSATION, "agent-assistant-live");
  const stored = {
    id: storedRowId,
    conversationId: AGENT_CONVERSATION,
    role: "assistant" as const,
    text: "Nothing moved in the notes",
    createdAt: "2026-12-07T09:14:05.000Z",
    deviceId: "device",
    status: "complete" as const
  };
  await act(async () => {
    root.update(element([agentRecord([...AGENT_RECORD_MESSAGES, stored])]));
  });
  await settle();

  // The stored row retires the live copy on its own: one assistant turn for the
  // reply, not two, and no second answer waiting for the run to settle.
  expect(assistantTurns(root)).toHaveLength(2);
  expect(root.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);
  root.unmount();
});

test("a card named by the live message paints once, live and after settle", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const rowId = agentMessageRowId(AGENT_CONVERSATION, "agent-assistant-traced");
  const evolu = fakeAgentEvolu([
    fakeToolRow({ id: "tool-agent-2", messageId: rowId, name: "read", status: "completed" })
  ]);
  const agent = agentFixture(commands, { evolu, source: source.source });
  const record = agentRecord();
  // Stable ports and clock, so the panel keeps its live state across the record
  // update this test drives.
  const auth = signedInAuth();
  const connectFixture = async () => connection;
  const clock = () => NOW;
  const chat = async () => {
    throw new Error("agent mode must not use the chat stream");
  };
  const element = (records: readonly ConversationRecord[]): ReactElement => (
    <M1Chat
      auth={auth}
      connect={connectFixture}
      streamChat={chat}
      storage={null}
      conversationStorage={null}
      history={agentHistory(records)}
      agent={agent}
      now={clock}
    />
  );

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element([record]));
  });
  await settle();

  await submit(root, "Check the notes");
  await settle();
  expect(calls.prompt).toHaveLength(1);

  await act(async () => {
    source.emit("agent://delta", { conversationId: AGENT_CONVERSATION, text: "Checking" });
  });
  await act(async () => {
    source.emit("agent://message", {
      conversationId: AGENT_CONVERSATION,
      messageId: "agent-assistant-traced",
      role: "assistant",
      text: "The notes are clear",
      createdAt: "2026-12-07T09:14:06.000Z"
    });
  });
  await settle();
  // The card names the row the message will become, so the live trace finds it.
  expect(occurrences(text(root), "Opened a file")).toBe(1);

  await act(async () => {
    source.emit("agent://settled", {
      conversationId: AGENT_CONVERSATION,
      sessionId: AGENT_START.sessionId,
      aborted: false
    });
  });
  await settle();
  expect(occurrences(text(root), "Opened a file")).toBe(1);

  const stored = {
    id: rowId,
    conversationId: AGENT_CONVERSATION,
    role: "assistant" as const,
    text: "The notes are clear",
    createdAt: "2026-12-07T09:14:06.000Z",
    deviceId: "device",
    status: "complete" as const
  };
  await act(async () => {
    root.update(element([agentRecord([...AGENT_RECORD_MESSAGES, stored])]));
  });
  await settle();

  // The stored reply owns the same card: still one, never two.
  expect(occurrences(text(root), "Opened a file")).toBe(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);
  root.unmount();
});

test("a failed agent run offers Try again and re-prompts without a second user row", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await flushAgentWork();

  await submit(root, "Try the run");
  await settle();
  expect(calls.prompt).toHaveLength(1);
  const conversationId = calls.prompt[0]?.conversationId ?? "";

  await act(async () => {
    source.emit("agent://error", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      code: "agent-run-failed",
      message: "pi exited with status 1"
    });
  });
  await settle();

  expect(text(root)).toContain("Cottage stopped unexpectedly.");
  // The saved prompt is the one recovery the reader has besides discarding it.
  expect(hostButton(root, "Try again")).toBeDefined();
  expect(hostButton(root, "Discard")).toBeDefined();

  await act(async () => {
    hostButton(root, "Try again")?.props.onClick();
  });
  await settle();

  // The same stored text is handed to the runtime again: no second user row,
  // no second prompt row, and the run is live once more.
  expect(calls.prompt).toHaveLength(2);
  expect(calls.prompt[1]).toEqual({ conversationId, text: "Try the run" });
  expect(occurrences(messageLog(root), "Try the run")).toBe(1);
  expect(text(root)).not.toContain("Cottage stopped unexpectedly.");
  expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(1);
  root.unmount();
});

/**
 * A run's failure and its settle can reach the panel in one batch. The settle
 * ends the live phase, and the failure is what explains it: losing the reason
 * would leave the bare "send it again" note, which names no cause at all.
 */
test("a settle that arrives with the run's failure keeps the reason", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await flushAgentWork();

  await submit(root, "Ask the notes");
  await settle();
  expect(calls.prompt).toHaveLength(1);
  const conversationId = calls.prompt[0]?.conversationId ?? "";

  await act(async () => {
    source.emit("agent://error", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      code: "agent-provider-unavailable",
      message: "the provider did not answer"
    });
    source.emit("agent://settled", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      aborted: false
    });
  });
  await settle();

  expect(text(root)).toContain("Cottage's AI service couldn't be reached.");
  expect(text(root)).not.toContain("Send it again or discard the saved prompt.");
  expect(hostButton(root, "Try again")).toBeDefined();
  root.unmount();
});

test("two Try again presses in one tick start one run", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await flushAgentWork();

  await submit(root, "Try the run");
  await settle();
  expect(calls.prompt).toHaveLength(1);
  const conversationId = calls.prompt[0]?.conversationId ?? "";

  await act(async () => {
    source.emit("agent://error", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      code: "agent-run-failed",
      message: "pi exited with status 1"
    });
  });
  await settle();

  // Both presses read the state before the first one has reached `promptAgent`:
  // the run is latched at the press, so the second is refused.
  const retry = hostButton(root, "Try again");
  expect(retry).toBeDefined();
  await act(async () => {
    retry?.props.onClick();
    retry?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(calls.prompt).toHaveLength(2);
  expect(occurrences(messageLog(root), "Try the run")).toBe(1);

  // One run produces one reply: the message paints once, in one live turn.
  await act(async () => {
    source.emit("agent://message", {
      conversationId,
      messageId: "agent-assistant-retried",
      role: "assistant",
      text: "The notes are clear now",
      createdAt: "2026-12-07T09:14:07.000Z"
    });
  });
  await settle();

  expect(occurrences(messageLog(root), "The notes are clear now")).toBe(1);
  expect(assistantTurns(root)).toHaveLength(1);
  root.unmount();
});

test("the agent run offers no chat-model retry or regenerate", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Investigate the notes");
  await settle();

  // The agent took the prompt; no chat-model retry is offered for it.
  expect(calls.prompt).toHaveLength(1);
  expect(root.root.findAllByProps({ "aria-label": "Retry last turn" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "aria-label": "Regenerate reply" })).toHaveLength(0);
  root.unmount();
});

/** Flushes promise work under fake timers without waiting on a real timeout. */
async function flushAgentWork(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  });
}

test("a settled run disarms the stop watchdog before it can fire", async () => {
  jest.useFakeTimers();
  try {
    const { commands, calls } = agentCommands({ running: true });
    const source = fakeAgentSource();
    const root = await render({
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: new MemoryStorage(),
      agent: agentFixture(commands, { source: source.source }),
      now: () => NOW
    });
    await flushAgentWork();

    await submit(root, "Investigate the notes");
    await flushAgentWork();
    expect(calls.prompt).toHaveLength(1);
    const conversationId = calls.prompt[0]?.conversationId ?? "";

    await act(async () => {
      root.root.findByProps({ "aria-label": "Stop generating" }).props.onClick();
    });
    await flushAgentWork();

    // The runtime answers well inside the window; the note is said once here.
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    await act(async () => {
      source.emit("agent://settled", {
        conversationId,
        sessionId: AGENT_START.sessionId,
        aborted: true
      });
    });
    await flushAgentWork();
    expect(occurrences(text(root), "The reply is saved as far as it got.")).toBe(1);

    // Past the watchdog and past the 2s hand-off fallback: still one note.
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    await flushAgentWork();
    expect(occurrences(text(root), "The reply is saved as far as it got.")).toBe(1);
    expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);
    root.unmount();
  } finally {
    jest.useRealTimers();
  }
});

test("a lost settled event lets the stop watchdog clear in-flight after 10s", async () => {
  jest.useFakeTimers();
  try {
    const { commands, calls } = agentCommands({ running: true });
    const source = fakeAgentSource();
    let streams = 0;
    const root = await render({
      connect: async () => connection,
      streamChat: async (_client, _context, model) => {
        streams += 1;
        return { text: "Chat reply", model };
      },
      storage: null,
      conversationStorage: new MemoryStorage(),
      agent: agentFixture(commands, { source: source.source }),
      now: () => NOW
    });
    await flushAgentWork();

    await submit(root, "Investigate the notes");
    await flushAgentWork();
    expect(calls.prompt).toHaveLength(1);

    await act(async () => {
      root.root.findByProps({ "aria-label": "Stop generating" }).props.onClick();
    });
    await flushAgentWork();
    expect(calls.cancel).toHaveLength(1);

    // No settled event ever arrives; the watchdog is the only way out.
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    await flushAgentWork();

    expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);
    expect(occurrences(text(root), "The reply is saved as far as it got.")).toBe(1);
    expect(streams).toBe(0);
    root.unmount();
  } finally {
    jest.useRealTimers();
  }
});

test("an agent run refuses a second send and keeps the draft", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  let streams = 0;
  const agent = agentFixture(commands, { source: source.source });
  const record = agentRecord();
  // Stable ports and clock: new identities re-verify the router and remount the
  // panel, which is not what this test is about.
  const auth = signedInAuth();
  const connectFixture = async () => connection;
  const clock = () => NOW;
  const chat = async (_client: unknown, _context: unknown, model: string) => {
    streams += 1;
    return { text: "Chat reply", model };
  };
  const element = (records: readonly ConversationRecord[]): ReactElement => (
    <M1Chat
      auth={auth}
      connect={connectFixture}
      streamChat={chat}
      storage={null}
      conversationStorage={null}
      history={agentHistory(records)}
      agent={agent}
      now={clock}
    />
  );

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element([record]));
  });
  await settle();

  await submit(root, "First prompt");
  await settle();
  expect(calls.prompt).toHaveLength(1);

  // Typed while the run is live: nothing queues, because a native shell has no
  // chat-model drain. The draft stays in the field for the reader.
  await submit(root, "Second prompt");
  await settle();
  expect(calls.prompt).toHaveLength(1);
  expect(root.root.findByType("textarea").props.value).toBe("Second prompt");

  // The runtime stores the reply and settles; the draft is still there.
  await act(async () => {
    source.emit("agent://message", {
      conversationId: AGENT_CONVERSATION,
      messageId: "agent-assistant-queued",
      role: "assistant",
      text: "First answer",
      createdAt: "2026-12-07T09:14:04.000Z"
    });
  });
  const stored = {
    id: agentMessageRowId(AGENT_CONVERSATION, "agent-assistant-queued"),
    conversationId: AGENT_CONVERSATION,
    role: "assistant" as const,
    text: "First answer",
    createdAt: "2026-12-07T09:14:04.000Z",
    deviceId: "device",
    status: "complete" as const
  };
  await act(async () => {
    root.update(element([agentRecord([...AGENT_RECORD_MESSAGES, stored])]));
  });
  await act(async () => {
    source.emit("agent://settled", {
      conversationId: AGENT_CONVERSATION,
      sessionId: AGENT_START.sessionId,
      aborted: false
    });
  });
  await settle();

  const resume = () =>
    root.root
      .findAllByType("button")
      .filter((node) => node.props["aria-label"] === "Send queued messages");

  // No Resume control, no queue caption and no chat-model call.
  expect(resume()).toHaveLength(0);
  expect(text(root)).not.toContain("paused");
  expect(streams).toBe(0);
  expect(calls.prompt).toHaveLength(1);
  expect(root.root.findByType("textarea").props.value).toBe("Second prompt");
  expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);
  root.unmount();
});

test("a settled run with no stored row drops its live reasoning", async () => {
  jest.useFakeTimers();
  try {
    const { commands, calls } = agentCommands({ running: true });
    const source = fakeAgentSource();
    const agent = agentFixture(commands, { source: source.source });
    const record = agentRecord();
    const element = (records: readonly ConversationRecord[]): ReactElement => (
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={async () => {
          throw new Error("agent mode must not use the chat stream");
        }}
        storage={null}
        conversationStorage={null}
        history={agentHistory(records)}
        agent={agent}
        now={() => NOW}
      />
    );

    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(element([record]));
    });
    await flushAgentWork();

    await submit(root, "Think about the notes");
    await flushAgentWork();
    expect(calls.prompt).toHaveLength(1);

    await act(async () => {
      source.emit("agent://thinking", {
        conversationId: AGENT_CONVERSATION,
        index: 0,
        phase: "start",
        text: ""
      });
      source.emit("agent://thinking", {
        conversationId: AGENT_CONVERSATION,
        index: 0,
        phase: "delta",
        text: "Plan."
      });
      source.emit("agent://thinking", {
        conversationId: AGENT_CONVERSATION,
        index: 0,
        phase: "end",
        text: ""
      });
    });
    await flushAgentWork();
    expect(root.root.findAllByProps({ "data-testid": "m1-thinking-toggle" })).toHaveLength(1);

    await act(async () => {
      source.emit("agent://settled", {
        conversationId: AGENT_CONVERSATION,
        sessionId: AGENT_START.sessionId,
        aborted: false
      });
    });
    await flushAgentWork();
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    await flushAgentWork();

    expect(root.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-thinking-toggle" })).toHaveLength(0);
    expect(text(root)).not.toContain("Thought for");
    expect(text(root)).toContain("Cottage stopped before it could finish. Try again.");
    root.unmount();
  } finally {
    jest.useRealTimers();
  }
});

test("a live run owns its running cards and the stored trace borrows none", async () => {
  jest.useFakeTimers();
  try {
    const { commands, calls } = agentCommands({ running: true });
    const source = fakeAgentSource();
    const evolu = fakeAgentEvolu([
      fakeToolRow({
        id: "orphan-read",
        messageId: null,
        name: "read",
        status: "running",
        input: { path: "notes.md" },
        output: null
      })
    ]);
    const agent = agentFixture(commands, { evolu, source: source.source });
    const record = agentRecord();
    const element = (records: readonly ConversationRecord[]): ReactElement => (
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={async () => {
          throw new Error("agent mode must not use the chat stream");
        }}
        storage={null}
        conversationStorage={null}
        history={agentHistory(records)}
        agent={agent}
        now={() => NOW}
      />
    );

    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(element([record]));
    });
    await flushAgentWork();

    await submit(root, "Look at the notes");
    await flushAgentWork();
    expect(calls.prompt).toHaveLength(1);

    await act(async () => {
      source.emit("agent://delta", {
        conversationId: AGENT_CONVERSATION,
        text: "Reading the notes"
      });
    });
    await flushAgentWork();

    // The probe: one running card, and it belongs to the live turn only.
    expect(occurrences(text(root), "Opening a file")).toBe(1);

    // No stored row for this run: the panel's 2s fallback ends the live phase.
    // The cards belong to the turn that is still unanswered, so no earlier
    // reply claims them.
    await act(async () => {
      source.emit("agent://settled", {
        conversationId: AGENT_CONVERSATION,
        sessionId: AGENT_START.sessionId,
        aborted: false
      });
    });
    await flushAgentWork();
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    await flushAgentWork();

    expect(occurrences(text(root), "Opening a file")).toBe(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);
    root.unmount();
  } finally {
    jest.useRealTimers();
  }
});

test("tool cards stay in the turn that ran them", async () => {
  const { commands } = agentCommands({ running: false });
  const evolu = fakeAgentEvolu([
    fakeToolRow({ id: "first-turn-read", startedAt: "2026-12-07T09:14:02.000Z" }),
    fakeToolRow({ id: "second-turn-read", startedAt: "2026-12-07T09:15:02.000Z" })
  ]);
  const record = agentRecord([
    {
      id: "agent-user-1",
      conversationId: AGENT_CONVERSATION,
      role: "user" as const,
      text: "What changed in the notes?",
      createdAt: "2026-12-07T09:14:00.000Z",
      deviceId: "device",
      status: "complete" as const
    },
    {
      id: "agent-assistant-1",
      conversationId: AGENT_CONVERSATION,
      role: "assistant" as const,
      text: "The notes are unchanged so far.",
      createdAt: "2026-12-07T09:14:04.000Z",
      deviceId: "device",
      status: "complete" as const
    },
    {
      id: "agent-user-2",
      conversationId: AGENT_CONVERSATION,
      role: "user" as const,
      text: "Check them again?",
      createdAt: "2026-12-07T09:15:00.000Z",
      deviceId: "device",
      status: "complete" as const
    },
    {
      id: "agent-assistant-2",
      conversationId: AGENT_CONVERSATION,
      role: "assistant" as const,
      text: "Still unchanged.",
      createdAt: "2026-12-07T09:15:04.000Z",
      deviceId: "device",
      status: "complete" as const
    }
  ]);

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={fixtureStream}
        storage={null}
        conversationStorage={null}
        history={agentHistory([record])}
        agent={agentFixture(commands, { evolu })}
        now={() => NOW}
      />
    );
  });
  await flushAgentWork();

  // Two tool-only turns, each with one card that names no reply. Each card
  // counts under its own turn; neither joins the other, and the last reply is
  // not a sum of the conversation.
  expect(occurrences(text(root), "Used 1 action")).toBe(2);
  expect(text(root)).not.toContain("Used 2 actions");
  root.unmount();
});

test("a runtime error ends the run and names the real cause", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await flushAgentWork();

  await submit(root, "Try the run");
  await settle();
  expect(calls.prompt).toHaveLength(1);
  const conversationId = calls.prompt[0]?.conversationId ?? "";

  await act(async () => {
    source.emit("agent://error", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      code: "agent-provider-unavailable",
      message: "provider timed out"
    });
  });
  await settle();

  // The code the runtime sent decides the sentence, exactly as a refused
  // command does; the generic "stopped before it could finish" would hide a
  // provider outage behind an unexplained failure.
  expect(occurrences(text(root), "Cottage's AI service couldn't be reached.")).toBe(1);
  expect(text(root)).not.toContain("Cottage stopped before it could finish.");
  expect(text(root)).not.toContain("Cottage couldn't start.");
  // The runtime's code and message are not user-facing copy.
  expect(text(root)).not.toContain("provider timed out");
  expect(text(root)).not.toContain("agent-provider-unavailable");
  expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);

  // The saved prompt is still in the transcript, and the phone note offers the
  // only way out: Discard. Neither the message nor the recovery action went
  // missing when the run failed.
  expect(text(root)).toContain("Try the run");
  expect(hostButton(root, "Discard")).toBeDefined();
  root.unmount();
});

test("an unknown mid-run code reads as a stopped run, not a start that failed", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await flushAgentWork();

  await submit(root, "Try the run");
  await settle();
  const conversationId = calls.prompt[0]?.conversationId ?? "";

  await act(async () => {
    source.emit("agent://error", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      code: "runtime-control-protocol",
      message: "channel closed"
    });
  });
  await settle();

  // The session had started before it failed, so "couldn't start" would be a
  // false claim about what the person just watched.
  expect(occurrences(text(root), "Cottage stopped before it could finish. Try again.")).toBe(1);
  expect(text(root)).not.toContain("Cottage couldn't start. Check the connection");
  expect(text(root)).not.toContain("channel closed");
  root.unmount();
});

test("a generic run failure keeps its own sentence", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new MemoryStorage(),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });
  await flushAgentWork();

  await submit(root, "Try the run");
  await settle();
  const conversationId = calls.prompt[0]?.conversationId ?? "";

  await act(async () => {
    source.emit("agent://error", {
      conversationId,
      sessionId: AGENT_START.sessionId,
      code: "agent-run-failed",
      message: "pi exited with status 1"
    });
  });
  await settle();

  expect(occurrences(text(root), "Cottage stopped unexpectedly.")).toBe(1);
  expect(text(root)).not.toContain("pi exited");
  expect(text(root)).not.toContain("agent-run-failed");
  root.unmount();
});

const PROJECT_A: ProjectRecord = {
  id: "pilot",
  name: "Pilot renewal",
  createdAt: "2026-12-01T09:00:00.000Z",
  instructions: null
};

const PROJECT_B: ProjectRecord = {
  id: "atlas",
  name: "Atlas",
  createdAt: "2026-12-02T09:00:00.000Z",
  instructions: null
};

function projectConversation(id: string, projectId: string, title: string): ConversationRecord {
  return {
    id,
    title,
    model: "gpt-oss-120b",
    createdAt: "2026-12-07T09:12:00.000Z",
    projectId,
    messages: [
      {
        id: `${id}-m`,
        conversationId: id,
        role: "user",
        text: title,
        createdAt: "2026-12-07T09:12:00.000Z",
        deviceId: "device",
        status: "complete"
      }
    ]
  };
}

function projectHistory(
  records: readonly ConversationRecord[],
  projects: readonly ProjectRecord[],
  overrides: Partial<M1ChatHistory> = {}
): M1ChatHistory {
  return {
    ...agentHistory(records),
    projects,
    setProjectInstructions: async () => {},
    ...overrides
  };
}

function railProjectButton(root: ReactTestRenderer, name: string): ReactTestInstance | undefined {
  return root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === `Open project ${name}`);
}

function projectPage(root: ReactTestRenderer): ReactTestInstance | undefined {
  return root.root.findAllByProps({ "data-testid": "m1-project-home" })[0];
}

function pageButton(page: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return page
    .findAllByType("button")
    .find((node) => visibleText(node).replace(/\s+/g, " ").trim() === label);
}

async function openProjectPage(root: ReactTestRenderer, name: string): Promise<void> {
  await act(async () => {
    railProjectButton(root, name)?.props.onClick({ currentTarget: null });
  });
  await settle();
}

function projectPickerTrigger(root: ReactTestRenderer): ReactTestInstance {
  return root.root.findByProps({ "data-testid": "m1-project-picker-trigger" });
}

async function openProjectPicker(root: ReactTestRenderer): Promise<void> {
  await act(async () => {
    projectPickerTrigger(root).props.onClick();
  });
}

async function chooseProjectFromPicker(root: ReactTestRenderer, name: string): Promise<void> {
  await openProjectPicker(root);
  const row = root.root
    .findAllByProps({ role: "menuitemradio" })
    .find((node) => visibleText(node).trim().startsWith(name));
  if (row === undefined) throw new Error(`No project row named ${name}`);
  await act(async () => {
    row.props.onClick();
  });
}

async function chooseFolderFromPicker(root: ReactTestRenderer): Promise<void> {
  await openProjectPicker(root);
  const row = root.root
    .findAllByProps({ role: "menuitem" })
    .find((node) => visibleText(node).trim() === "Open folder as project…");
  if (row === undefined) throw new Error("No folder row");
  await act(async () => {
    row.props.onClick();
  });
}

async function createProjectInPicker(
  root: ReactTestRenderer,
  name: string,
  folder = false
): Promise<void> {
  await openProjectPicker(root);
  const row = root.root.findByProps({ "data-testid": "m1-project-picker-create" });
  await act(async () => {
    row.props.onClick();
  });
  if (folder) {
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-create-project-folder" }).props.onClick();
    });
  }
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-create-project-name" })
      .props.onChange({ target: { value: name } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-create-project-submit" }).props.onClick();
  });
  await settle();
}

test("a rail project opens its page, keeps the rail, and hides folder controls without a picker", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A]),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");

  const page = projectPage(root);
  expect(page).toBeDefined();
  expect(page!.props.id).toBe("m1-project-home");
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-open" }).props["aria-current"]
  ).toBe("page");

  // The skip link follows the open surface, so the project page is its target.
  const skip = root.root.findByProps({ "data-testid": "m1-skip-link" });
  expect(skip.props.href).toBe("#m1-project-home");
  expect(visibleText(skip)).toBe("Skip to project");

  expect(visibleText(page!.findByProps({ "data-testid": "m1-project-title" }))).toBe(
    "Pilot renewal"
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-project" }).length).toBeGreaterThan(
    0
  );
  // A browser has no folder port, so the card and its sentence are not drawn.
  expect(visibleText(page!)).not.toContain("Project folder");
  expect(visibleText(page!)).toContain("No project instructions yet.");

  root.unmount();
});

test("a project chat starts with the app instruction and the project's", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const project: ProjectRecord = { ...PROJECT_A, instructions: "Answer in French." };
  const record: ConversationRecord = { ...agentRecord(), projectId: project.id };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [project]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Summarise clause 4.2");
  await settle();

  // The open conversation fixes this chat's project, so its instructions are
  // what a new session for it appends, after the app's own.
  expect(calls.start[0]?.instructions).toContain("App instructions:");
  expect(calls.start[0]?.instructions).toContain("Project instructions:\nAnswer in French.");
  root.unmount();
});

test("a project with no instructions adds no project heading", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const project: ProjectRecord = { ...PROJECT_A, instructions: null };
  const record: ConversationRecord = { ...agentRecord(), projectId: project.id };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [project]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Summarise clause 4.2");
  await settle();

  expect(calls.start[0]?.instructions).toContain("App instructions:");
  expect(calls.start[0]?.instructions).not.toContain("Project instructions:");
  root.unmount();
});

test("a chat whose project was deleted starts with only the app instruction", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const record: ConversationRecord = { ...agentRecord(), projectId: "deleted-project" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Summarise clause 4.2");
  await settle();

  expect(calls.start[0]?.instructions).toContain("App instructions:");
  expect(calls.start[0]?.instructions).not.toContain("Project instructions:");
  root.unmount();
});

test("a chat whose project was deleted keeps the folder it was given", async () => {
  const storage = new MemoryStorage();
  setProjectRoot(storage, "deleted-project", "/Projects/deleted-folder");
  const { commands, calls } = agentCommands({ running: false });
  const record: ConversationRecord = { ...agentRecord(), projectId: "deleted-project" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await submit(root, "Summarise clause 4.2");
  await settle();

  // The project row is gone, so no instructions travel; the folder this device
  // stored for the chat's project id still does.
  expect(calls.start[0]?.workspaceRoot).toBe("/Projects/deleted-folder");
  expect(calls.start[0]?.instructions).not.toContain("Project instructions:");
  root.unmount();
});

test("the palette finds a project with its live chat count and opens its page", async () => {
  const archived = {
    ...projectConversation("chat-archived", "pilot", "Old renewal"),
    archivedAt: "2026-12-08T09:00:00.000Z"
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory(
      [projectConversation("chat-a", "pilot", "Renewal clause 4.2"), archived],
      [PROJECT_A]
    ),
    now: () => NOW
  });

  await act(async () => {
    button(root, "Search threads and commands")?.props.onClick();
  });

  const input = root.root.findByProps({ role: "combobox" });
  await act(async () => {
    input.props.onChange({ target: { value: "pilot" } });
  });

  const row = root.root
    .findAllByProps({ "data-testid": "m1-command-item" })
    .find((node) => node.props["data-id"] === "pilot");
  expect(row).toBeDefined();
  // The count is live chats: the archived one is not work in the folder.
  const content = visibleText(row!).replace(/\s+/g, " ");
  expect(content).toContain("Pilot renewal");
  expect(content).toContain("1 thread");

  await act(async () => {
    row?.props.onClick();
  });
  await settle(SURFACE_EXIT_MS);

  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" })).toHaveLength(0);
  const page = projectPage(root);
  expect(page).toBeDefined();
  expect(visibleText(page!.findByProps({ "data-testid": "m1-project-title" }))).toBe(
    "Pilot renewal"
  );

  root.unmount();
});

test("a chat row closes the project page and opens that conversation", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory(
      [projectConversation("chat-a", "pilot", "Renewal clause 4.2")],
      [PROJECT_A]
    ),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  expect(
    root.root.findByProps({ "data-testid": "m1-new-chat" }).props["aria-current"]
  ).toBeUndefined();
  const page = projectPage(root)!;
  const row = page.findByProps({ "data-testid": "m1-project-chat" });

  await act(async () => {
    row.props.onClick();
  });
  await settle();

  expect(projectPage(root)).toBeUndefined();
  expect(activeRowTitle(root)).toBe("Renewal clause 4.2");

  root.unmount();
});

test("opening a project page leaves only that project selected in the rail", async () => {
  const record = projectConversation("chat-a", "pilot", "Renewal clause 4.2");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A]),
    now: () => NOW
  });
  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  if (toggle.props["aria-expanded"] !== true) {
    await act(async () => {
      toggle.props.onClick();
    });
  }
  expect(activeRowTitle(root)).toBe("Renewal clause 4.2");

  await openProjectPage(root, "Pilot renewal");

  expect(activeRowTitle(root)).toBe("");
  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  expect(open.props["aria-current"]).toBe("page");
  expect(open.props["data-active"]).toBe("true");
  root.unmount();
});

test("starting a new thread in a project selects that project in the rail", async () => {
  const record = projectConversation("chat-a", "pilot", "Renewal clause 4.2");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A, PROJECT_B]),
    now: () => NOW
  });

  await act(async () => {
    root.root.findByProps({ "data-project-new-chat": "pilot" }).props.onClick();
  });
  await settle();

  expect(activeRowTitle(root)).toBe("");
  const open = root.root
    .findAllByProps({ "data-testid": "m1-sidebar-project-open" })
    .find((node) => node.props["aria-label"] === "Open project Pilot renewal");
  expect(open?.props["aria-current"]).toBe("page");
  expect(open?.props["data-active"]).toBe("true");
  expect(
    root.root.findByProps({ "data-testid": "m1-new-chat" }).props["aria-current"]
  ).toBeUndefined();
  root.unmount();
});

test("New chat on the project page closes it", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A]),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  await act(async () => {
    pageButton(projectPage(root)!, "New thread")?.props.onClick();
  });
  await settle();

  expect(projectPage(root)).toBeUndefined();
  expect(text(root)).toContain(M1_START_COPY.hero);

  root.unmount();
});

test("the start screen picks a project, and its folder reaches agent_start", async () => {
  const storage = new MemoryStorage();
  setProjectRoot(storage, "pilot", "/Projects/pilot-renewal");
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  const slot = root.root.findByProps({ "data-testid": "m1-project-slot" });
  expect(slot.findAllByProps({ "data-testid": "m1-project-picker-trigger" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-project-picker-trigger" })).toHaveLength(1);
  expect(visibleText(projectPickerTrigger(root))).toBe("");
  expect(projectPickerTrigger(root).props["aria-label"]).toBe(
    "Project for this thread: No project"
  );
  expect(projectPickerTrigger(root).props["title"]).toBe("No project");
  await chooseProjectFromPicker(root, "Pilot renewal");
  await settle();

  expect(visibleText(projectPickerTrigger(root))).toContain("Pilot renewal");
  expect(projectPickerTrigger(root).props["aria-label"]).toBe(
    "Project for this thread: Pilot renewal"
  );

  await submit(root, "Compare the two redlines");
  await settle();

  expect(calls.start).toHaveLength(1);
  expect(calls.start[0]?.workspaceRoot).toBe("/Projects/pilot-renewal");

  root.unmount();
});

test("the default start and thread surfaces have no footer tray and keep the compact picker in the toolbar", async () => {
  const storage = new MemoryStorage();
  setProjectRoot(storage, "pilot", "/Projects/pilot-renewal");
  const start = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A, PROJECT_B]),
    now: () => NOW
  });

  expect(start.root.findAllByProps({ "data-testid": "m1-start-tray" })).toEqual([]);
  expect(start.root.findAllByProps({ "data-testid": "m1-project-slot" })).toHaveLength(1);
  expect(projectPickerTrigger(start).props["aria-label"]).toBe(
    "Project for this thread: No project"
  );
  await chooseProjectFromPicker(start, "Pilot renewal");
  await settle();
  expect(start.root.findAllByProps({ "data-testid": "m1-start-tray" })).toEqual([]);
  expect(visibleText(projectPickerTrigger(start))).toContain("Pilot renewal");
  start.unmount();

  const thread = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history: projectHistory(
      [projectConversation("thread", "pilot", "Pilot thread")],
      [PROJECT_A, PROJECT_B]
    ),
    now: () => NOW
  });
  await settle();

  expect(thread.root.findAllByProps({ "data-testid": "m1-thread-tray" })).toEqual([]);
  expect(thread.root.findAllByProps({ "data-testid": "m1-thread-console" })).toHaveLength(1);
  expect(thread.root.findAllByProps({ "data-testid": "m1-project-slot" })).toHaveLength(1);
  expect(visibleText(projectPickerTrigger(thread))).toContain("Pilot renewal");
  expect(projectPickerTrigger(thread).props["aria-label"]).toBe(
    "Project for this thread: Pilot renewal"
  );
  await openProjectPicker(thread);
  expect(thread.root.findAllByProps({ role: "menuitemradio" }).length).toBeGreaterThan(0);
  thread.unmount();
});

test("choosing a folder on the start screen creates a project for it", async () => {
  const storage = new MemoryStorage();
  const created: string[] = [];
  const folderPicker: FolderPickerPort = { pick: async () => "/Projects/pilot-renewal" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    folderPicker,
    history: projectHistory([], [], {
      createProject: async (name) => {
        created.push(name);
        return "created-project";
      }
    }),
    now: () => NOW
  });

  await chooseFolderFromPicker(root);
  await settle();

  expect(created).toEqual(["pilot-renewal"]);
  expect(readProjectRoots(storage)["created-project"]).toBe("/Projects/pilot-renewal");
  expect(root.root.findAllByProps({ "data-testid": "m1-project-picker-notice" })).toHaveLength(0);

  root.unmount();
});

test("a cancelled folder picker creates no project", async () => {
  const storage = new MemoryStorage();
  const created: string[] = [];
  const folderPicker: FolderPickerPort = { pick: async () => null };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    folderPicker,
    history: projectHistory([], [], {
      createProject: async (name) => {
        created.push(name);
        return "created-project";
      }
    }),
    now: () => NOW
  });

  await chooseFolderFromPicker(root);
  await settle();

  expect(created).toEqual([]);
  expect(readProjectRoots(storage)["created-project"]).toBeUndefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-project-picker-notice" })).toHaveLength(0);

  root.unmount();
});

test("a folder this device cannot store leaves no project behind", async () => {
  const storage = new MemoryStorage();
  storage.failWrites = true;
  const deleted: string[] = [];
  const folderPicker: FolderPickerPort = { pick: async () => "/Projects/pilot-renewal" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    folderPicker,
    history: projectHistory([], [], {
      createProject: async () => "created-project",
      deleteProject: async (id) => {
        deleted.push(id);
      }
    }),
    now: () => NOW
  });

  await chooseFolderFromPicker(root);
  await settle();

  expect(deleted).toEqual(["created-project"]);
  expect(readProjectRoots(storage)["created-project"]).toBeUndefined();
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-project-picker-notice" }))).toBe(
    "That folder was not saved."
  );

  root.unmount();
});

test("the picker creates a named project", async () => {
  const created: string[] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: new MemoryStorage(),
    conversationStorage: null,
    history: projectHistory([], [], {
      createProject: async (name) => {
        created.push(name);
        return "created-project";
      }
    }),
    now: () => NOW
  });

  await createProjectInPicker(root, "Renewal planning");

  expect(created).toEqual(["Renewal planning"]);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-create-project" })).toHaveLength(0);

  root.unmount();
});

test("a local desktop project needs a chosen folder before it can be submitted", async () => {
  const storage = new MemoryStorage();
  const created: string[] = [];
  const folderPicker: FolderPickerPort = { pick: async () => "/Projects/pilot-renewal" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    folderPicker,
    history: projectHistory([], [], {
      createProject: async (name) => {
        created.push(name);
        return "created-project";
      }
    }),
    now: () => NOW
  });

  await openProjectPicker(root);
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-project-picker-create" }).props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-create-project-name" })
      .props.onChange({ target: { value: "Renewal planning" } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-create-project-submit" }).props.onClick();
  });
  expect(root.root.findByProps({ "data-testid": "m1-create-project-submit" }).props.disabled).toBe(
    true
  );
  expect(created).toEqual([]);

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-create-project-folder" }).props.onClick();
  });
  expect(root.root.findByProps({ "data-testid": "m1-create-project-submit" }).props.disabled).toBe(
    false
  );
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-create-project-submit" }).props.onClick();
  });
  await settle();

  expect(created).toEqual(["Renewal planning"]);
  expect(readProjectRoots(storage)["created-project"]).toBe("/Projects/pilot-renewal");

  root.unmount();
});

test("the picker creates a project in a chosen folder", async () => {
  const storage = new MemoryStorage();
  const created: string[] = [];
  const folderPicker: FolderPickerPort = { pick: async () => "/Projects/pilot-renewal" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    folderPicker,
    history: projectHistory([], [], {
      createProject: async (name) => {
        created.push(name);
        return "created-project";
      }
    }),
    now: () => NOW
  });

  await createProjectInPicker(root, "Pilot renewal", true);

  expect(created).toEqual(["Pilot renewal"]);
  expect(readProjectRoots(storage)["created-project"]).toBe("/Projects/pilot-renewal");

  root.unmount();
});

test("a folder this device cannot store leaves the created project behind", async () => {
  const storage = new MemoryStorage();
  storage.failWrites = true;
  const deleted: string[] = [];
  const folderPicker: FolderPickerPort = { pick: async () => "/Projects/pilot-renewal" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    folderPicker,
    history: projectHistory([], [], {
      createProject: async () => "created-project",
      deleteProject: async (id) => {
        deleted.push(id);
      }
    }),
    now: () => NOW
  });

  await createProjectInPicker(root, "Pilot renewal", true);

  expect(deleted).toEqual(["created-project"]);
  expect(readProjectRoots(storage)["created-project"]).toBeUndefined();
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-create-project-error" }))).toBe(
    "That folder was not saved."
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-create-project" })).toHaveLength(1);

  root.unmount();
});

test("the desktop create dialog shows only the folder control", async () => {
  const folderPicker: FolderPickerPort = { pick: async () => "/Projects/pilot-renewal" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: new MemoryStorage(),
    conversationStorage: null,
    folderPicker,
    history: projectHistory([], [PROJECT_A]),
    now: () => NOW
  });

  await openProjectPicker(root);
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-project-picker-create" }).props.onClick();
  });
  await settle();

  const dialog = root.root.findByProps({ "data-testid": "m1-create-project" });
  expect(root.root.findAllByProps({ "data-testid": "m1-create-project-folder" })).toHaveLength(1);
  expect(dialog.props["aria-describedby"]).toBeUndefined();
  const text = visibleText(dialog);
  expect(text).toContain("Folder");
  expect(text).not.toContain("Source folder");
  expect(text).not.toContain("optional");
  expect(text).not.toContain("New chats in this project run");
  expect(text).not.toContain("characters");

  root.unmount();
});

test("a browser offers no folder row and its create dialog has no folder copy", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A]),
    now: () => NOW
  });

  await openProjectPicker(root);

  expect(
    root.root.findAllByProps({ role: "menuitem" }).some((node) => {
      return visibleText(node).includes("Open folder as project");
    })
  ).toBe(false);

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-project-picker-create" }).props.onClick();
  });
  await settle();

  const dialog = root.root.findByProps({ "data-testid": "m1-create-project" });
  expect(dialog.props["aria-describedby"]).toBeUndefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-create-project-folder" })).toHaveLength(0);
  const text = visibleText(dialog).toLowerCase();
  expect(text).not.toContain("folder");
  expect(text).not.toContain("desktop app");
  expect(text).not.toContain("optional");
  expect(text).not.toContain("characters");

  root.unmount();
});

test("a new chat in a project sends that project's folder to agent_start", async () => {
  const storage = new MemoryStorage();
  setProjectRoot(storage, "pilot", "/Projects/pilot-renewal");
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  await act(async () => {
    pageButton(projectPage(root)!, "New thread")?.props.onClick();
  });
  await settle();

  await submit(root, "Compare the two redlines");
  await settle();

  expect(calls.start).toHaveLength(1);
  expect(calls.start[0]?.workspaceRoot).toBe("/Projects/pilot-renewal");

  root.unmount();
});

test("a saved project folder needing approval keeps its root and retries only after Re-approve folder", async () => {
  const storage = new MemoryStorage();
  setProjectRoot(storage, "pilot", "/Projects/pilot-renewal");
  let picks = 0;
  let nextPick: string | null = null;
  const folderPicker: FolderPickerPort = {
    pick: async () => {
      picks += 1;
      return nextPick;
    }
  };
  const { commands, calls } = agentCommands({
    running: false,
    startFailures: ["agent-workspace-approval-required"]
  });
  const record = projectConversation("chat-a", "pilot", "Renewal clause 4.2");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A]),
    folderPicker,
    agent: agentFixture(commands),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  await act(async () => {
    projectPage(root)!.findByProps({ "data-testid": "m1-project-chat" }).props.onClick();
  });
  await settle();

  await submit(root, "Compare the two redlines");
  await settle();

  expect(calls.start).toHaveLength(1);
  expect(calls.start[0]?.workspaceRoot).toBe("/Projects/pilot-renewal");
  // No picker opens on its own, and the saved root is untouched by the refusal.
  expect(picks).toBe(0);
  expect(getProjectRoot(storage, "pilot")).toBe("/Projects/pilot-renewal");
  expect(text(root)).toContain("Approve this folder again to let Cottage use it.");
  expect(text(root)).not.toContain("Cottage couldn't accept that request.");
  expect(hostButton(root, "Re-approve folder")).toBeDefined();

  // Cancelling the picker leaves the failure and the saved root as they were.
  await act(async () => {
    hostButton(root, "Re-approve folder")?.props.onClick();
  });
  await settle();
  expect(picks).toBe(1);
  expect(calls.start).toHaveLength(1);
  expect(getProjectRoot(storage, "pilot")).toBe("/Projects/pilot-renewal");
  expect(text(root)).toContain("Approve this folder again to let Cottage use it.");

  // A canonical choice updates the saved root and retries the same start once.
  nextPick = "/Projects/pilot-canonical";
  await act(async () => {
    hostButton(root, "Re-approve folder")?.props.onClick();
  });
  await settle();
  expect(picks).toBe(2);
  expect(getProjectRoot(storage, "pilot")).toBe("/Projects/pilot-canonical");
  expect(calls.start).toHaveLength(2);
  expect(calls.start[1]?.workspaceRoot).toBe("/Projects/pilot-canonical");
  expect(calls.prompt).toHaveLength(1);
  expect(text(root)).not.toContain("Approve this folder again to let Cottage use it.");

  root.unmount();
});

test("a new chat in a project sends that project's instructions to agent_start", async () => {
  const { commands, calls } = agentCommands({ running: false });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [{ ...PROJECT_A, instructions: "Answer in French." }]),
    agent: agentFixture(commands),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  await act(async () => {
    pageButton(projectPage(root)!, "New thread")?.props.onClick();
  });
  await settle();

  await submit(root, "Compare the two redlines");
  await settle();

  expect(calls.start).toHaveLength(1);
  expect(calls.start[0]?.instructions).toContain("Project instructions:\nAnswer in French.");

  root.unmount();
});

test("the folder card shows the chosen path and applies to new chats", async () => {
  const storage = new MemoryStorage();
  const folderPicker: FolderPickerPort = { pick: async () => "/Projects/pilot-renewal" };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history: projectHistory(
      [projectConversation("chat-a", "pilot", "Renewal clause 4.2")],
      [PROJECT_A]
    ),
    folderPicker,
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  await act(async () => {
    pageButton(projectPage(root)!, "Choose folder…")?.props.onClick();
  });
  await settle();

  const page = projectPage(root)!;
  expect(visibleText(page.findByProps({ "data-testid": "m1-project-folder-path" }))).toBe(
    "/Projects/pilot-renewal"
  );
  expect(visibleText(page)).toContain("Applies to new threads.");

  root.unmount();
});

test("the project files show the listing, or one sentence when it cannot be read", async () => {
  const entries: WorkspaceEntry[] = [
    {
      name: "renewal-notes.md",
      path: "/Projects/pilot-renewal/renewal-notes.md",
      isDir: false,
      size: 5120,
      modifiedMs: null
    }
  ];
  const listed: WorkspacePort = {
    list: async () => entries,
    read: unusedRead,
    preview: unusedPreview
  };
  const refused: WorkspacePort = {
    list: async () => {
      throw new Error("agent-not-started");
    },
    read: unusedRead,
    preview: unusedPreview
  };
  const record = projectConversation("chat-a", "pilot", "Renewal clause 4.2");

  const ready = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A]),
    workspace: listed,
    now: () => NOW
  });
  await openProjectPage(ready, "Pilot renewal");
  await settle();

  expect(ready.root.findAllByProps({ "data-testid": "m1-project-file" })).toHaveLength(1);
  expect(text(ready)).toContain("renewal-notes.md");
  expect(text(ready)).toContain("5 KB");
  ready.unmount();

  const empty = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A]),
    workspace: refused,
    now: () => NOW
  });
  await openProjectPage(empty, "Pilot renewal");
  await settle();

  expect(empty.root.findAllByProps({ "data-testid": "m1-project-file" })).toHaveLength(0);
  expect(visibleText(empty.root.findByProps({ "data-testid": "m1-project-files-empty" }))).toBe(
    "Files appear here after you run a thread in this project."
  );
  empty.unmount();
});

test("a project folder drills in and returns to the project root", async () => {
  const listed: Array<string | null> = [];
  const nested: WorkspaceEntry[] = [
    {
      name: "2026.md",
      path: "/Projects/pilot-renewal/drafts/2026.md",
      isDir: false,
      size: 12,
      modifiedMs: null
    }
  ];
  const root: WorkspacePort = {
    list: async (_conversationId, path = null) => {
      listed.push(path);
      return path === null
        ? [
            {
              name: "drafts",
              path: "/Projects/pilot-renewal/drafts",
              isDir: true,
              size: 0,
              modifiedMs: null
            }
          ]
        : nested;
    },
    read: unusedRead,
    preview: unusedPreview
  };
  const record = projectConversation("chat-a", "pilot", "Renewal clause 4.2");
  const page = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([record], [PROJECT_A]),
    workspace: root,
    now: () => NOW
  });
  await openProjectPage(page, "Pilot renewal");
  await settle();

  await act(async () => {
    page.root
      .findAllByType("button")
      .find((node) => node.findAllByType("span").some((span) => span.props.title === "drafts"))
      ?.props.onClick();
  });
  await settle();
  expect(listed).toEqual([null, "/Projects/pilot-renewal/drafts"]);
  expect(text(page)).toContain("2026.md");
  expect(text(page)).toContain("drafts");

  await act(async () => {
    page.root.findByProps({ "data-testid": "m1-project-files-breadcrumb-back" }).props.onClick();
  });
  await settle();
  expect(listed).toEqual([null, "/Projects/pilot-renewal/drafts", null]);
  expect(text(page)).toContain("drafts");

  page.unmount();
});

test("switching projects mid-edit drops the draft and writes nothing to the other project", async () => {
  const writes: Array<{ projectId: string; text: string | null }> = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A, PROJECT_B], {
      setProjectInstructions: async (projectId, text) => {
        writes.push({ projectId, text });
      }
    }),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  await act(async () => {
    pageButton(projectPage(root)!, "Add instructions")?.props.onClick();
  });
  const editor = projectPage(root)!.findByType("textarea");
  await act(async () => {
    editor.props.onChange({ target: { value: "A's draft that must not reach B." } });
  });

  await openProjectPage(root, "Atlas");

  const page = projectPage(root)!;
  expect(visibleText(page.findByProps({ "data-testid": "m1-project-title" }))).toBe("Atlas");
  expect(page.findAllByType("textarea")).toHaveLength(0);
  expect(pageButton(page, "Add instructions")).toBeDefined();
  expect(writes).toEqual([]);

  root.unmount();
});

test("Cancel leaves the saved instructions in place and writes nothing", async () => {
  const writes: Array<{ projectId: string; text: string | null }> = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [{ ...PROJECT_A, instructions: "Answer in French." }], {
      setProjectInstructions: async (projectId, text) => {
        writes.push({ projectId, text });
      }
    }),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  await act(async () => {
    pageButton(projectPage(root)!, "Edit")?.props.onClick();
  });
  await act(async () => {
    projectPage(root)!
      .findByType("textarea")
      .props.onChange({ target: { value: "Something else entirely." } });
  });
  await act(async () => {
    pageButton(projectPage(root)!, "Cancel")?.props.onClick();
  });

  const page = projectPage(root)!;
  expect(page.findAllByType("textarea")).toHaveLength(0);
  expect(visibleText(page.findByProps({ "data-testid": "m1-project-instructions" }))).toBe(
    "Answer in French."
  );
  expect(writes).toEqual([]);

  root.unmount();
});

test("Escape closes the project actions menu", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A]),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  const page = projectPage(root)!;
  const kebab = page
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Project actions for Pilot renewal");
  await act(async () => {
    kebab?.props.onClick();
  });
  const menu = root.root.findByProps({ role: "menu" });

  await act(async () => {
    menu.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });

  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);

  root.unmount();
});

test("closing the page returns focus to the rail project that opened it", async () => {
  const focused: string[] = [];
  const nodes = focusNodes(focused, { current: null });
  const root = await renderWithFocus(
    {
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null,
      history: projectHistory([], [PROJECT_A]),
      now: () => NOW
    },
    nodes
  );

  const trigger = {
    focus: () => {
      focused.push("project-name");
    },
    isConnected: true
  } as unknown as HTMLButtonElement;

  await act(async () => {
    railProjectButton(root, "Pilot renewal")?.props.onClick({ currentTarget: trigger });
  });
  await settle();

  await act(async () => {
    root.root.findByType(ProjectHome).props.onBack();
  });
  await settle();

  expect(projectPage(root)).toBeUndefined();
  expect(focused).toContain("project-name");

  root.unmount();
});

/* ------------------------------------------------------------------------- *
 * Files from this chat
 *
 * The header lists the top level of the active conversation's native
 * workspace. The shell owns the read and the port calls; a browser, a draft,
 * or a chat that has not run keeps the header it had.
 * ------------------------------------------------------------------------- */

function filesRecord(
  id: string,
  title: string,
  createdAt: string,
  messageCount: number
): ConversationRecord {
  return {
    id,
    title,
    model: "gpt-oss-120b",
    createdAt,
    messages: Array.from({ length: messageCount }, (_, index) => ({
      id: `${id}-${index}`,
      conversationId: id,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: index === 0 ? "Write the renewal notes to a file." : "The notes are in the folder.",
      createdAt,
      deviceId: "device",
      status: "complete" as const
    }))
  };
}

/** The host button, not the icon-button wrapper that carries the same props. */
function filesControls(tree: ReactTestRenderer): ReactTestInstance[] {
  return tree.root
    .findAllByType("button")
    .filter((node) => node.props["data-testid"] === "m1-open-files");
}

const unusedPreview: WorkspacePort["preview"] = async () => {
  throw new Error("agent-preview-unavailable");
};

function textPreview(file: WorkspaceFile): WorkspacePreview {
  return { kind: "text", ...file };
}

/** A workspace read no listing test exercises: opening a folder must not read. */
async function unusedRead(): Promise<WorkspaceFile> {
  throw new Error("unexpected workspace read");
}

const FILES_ENTRIES: readonly WorkspaceEntry[] = [
  {
    name: "renewal-notes.md",
    path: "/workspace/agent/renewal-notes.md",
    isDir: false,
    size: 5120,
    modifiedMs: null
  },
  {
    name: "drafts",
    path: "/workspace/agent/drafts",
    isDir: true,
    size: 0,
    modifiedMs: null
  }
];

const NOTES_FILE: WorkspaceFile = {
  name: "renewal-notes.md",
  path: "/workspace/agent/renewal-notes.md",
  text: "# Renewal notes\n\nClause 4.2 stands.",
  size: 5120,
  truncated: false
};

test("the Files control appears only for a run conversation with a native workspace", async () => {
  const listed: WorkspacePort = { list: async () => [], read: unusedRead, preview: unusedPreview };
  const run = filesRecord("chat-run", "Renewal notes", "2026-12-07T09:12:00.000Z", 2);
  const draft = filesRecord("chat-draft", "New thread", "2026-12-07T10:12:00.000Z", 0);

  const browser = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([run]),
    now: () => NOW
  });
  await settle();
  expect(filesControls(browser)).toHaveLength(0);
  browser.unmount();

  // A conversation that has not run has no session folder yet.
  const unrun = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([draft]),
    workspace: listed,
    now: () => NOW
  });
  await settle();
  expect(filesControls(unrun)).toHaveLength(0);
  unrun.unmount();

  const native = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([run]),
    workspace: listed,
    now: () => NOW
  });
  await settle();
  const control = filesControls(native)[0]!;
  expect(control.props["aria-label"]).toBe("Files from this thread");
  expect(control.props["aria-haspopup"]).toBe("dialog");
  native.unmount();

  // The project page owns the header, and its Files section belongs to the page.
  const page = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory(
      [projectConversation("chat-a", PROJECT_A.id, "Renewal clause 4.2")],
      [PROJECT_A]
    ),
    workspace: listed,
    now: () => NOW
  });
  await settle();
  expect(filesControls(page)).toHaveLength(1);
  await openProjectPage(page, PROJECT_A.name);
  expect(filesControls(page)).toHaveLength(0);
  page.unmount();
});

test("the header names the workspace folder and opens Files at its root", async () => {
  const listed: Array<string | null> = [];
  const workspace: WorkspacePort = {
    list: async (_conversationId, path = null) => {
      listed.push(path);
      return FILES_ENTRIES;
    },
    read: unusedRead,
    preview: unusedPreview
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace,
    now: () => NOW
  });
  await settle();

  const location = root.root.findByProps({ "data-testid": "m1-chat-location" });
  expect(location.props["aria-label"]).toBe("Open files in Cottage app folder");
  expect(visibleText(location)).toBe("");

  await act(async () => {
    location.props.onClick();
  });
  await settle();

  expect(listed).toEqual([null]);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  root.unmount();
});

test("the Files panel drills into a folder, returns, and reveals the exact path", async () => {
  const listed: Array<string | null> = [];
  const opened: string[] = [];
  const revealed: string[] = [];
  const nested: WorkspaceEntry = {
    name: "2026.md",
    path: "/workspace/agent/drafts/2026.md",
    isDir: false,
    size: 12,
    modifiedMs: null
  };
  const workspace: WorkspacePort = {
    list: async (_conversationId, path = null) => {
      listed.push(path);
      return path === null ? FILES_ENTRIES : [nested];
    },
    read: unusedRead,
    preview: unusedPreview
  };
  const workspaceOpen: WorkspaceOpenPort = {
    open: async (path) => {
      opened.push(path);
    },
    reveal: async (path) => {
      revealed.push(path);
    }
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace,
    workspaceOpen,
    now: () => NOW
  });
  await settle();

  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();

  expect(listed).toEqual([null]);
  const rows = root.root.findAllByProps({ "data-testid": "m1-chat-file" });
  expect(rows).toHaveLength(2);
  expect(text(root)).toContain("renewal-notes.md");
  expect(text(root)).toContain("5 KB");
  expect(text(root)).toContain("drafts");

  // A folder lists in place; the path reaches the native listing, not the OS.
  await act(async () => {
    root.root.findByProps({ "aria-label": "Open drafts" }).props.onClick();
  });
  await settle();
  expect(listed).toEqual([null, "/workspace/agent/drafts"]);
  expect(opened).toEqual([]);
  expect(text(root)).toContain("2026.md");
  expect(text(root).match(/drafts/g)?.length ?? 0).toBeGreaterThan(0);

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-chat-files-breadcrumb-back" }).props.onClick();
  });
  await settle();
  expect(listed).toEqual([null, "/workspace/agent/drafts", null]);
  expect(text(root)).toContain("renewal-notes.md");

  await act(async () => {
    root.root.findByProps({ "aria-label": "Show renewal-notes.md in folder" }).props.onClick();
  });
  await settle();

  expect(revealed).toEqual(["/workspace/agent/renewal-notes.md"]);
  root.unmount();
});

test("the Files panel says when the folder is empty or unavailable", async () => {
  const empty = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: { list: async () => [], read: unusedRead, preview: unusedPreview },
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(empty, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(text(empty)).toContain("No files yet. Files the agent writes in this chat appear here.");
  empty.unmount();

  const unavailable = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: {
      list: async () => {
        throw new Error("agent-not-started");
      },
      read: unusedRead,
      preview: unusedPreview
    },
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(unavailable, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(text(unavailable)).toContain("This chat's files aren't on this device.");
  unavailable.unmount();
});

test("a refused open returns the preview to the list with the notice", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: {
      list: async () => FILES_ENTRIES,
      read: async () => NOTES_FILE,
      preview: async () => textPreview(NOTES_FILE)
    },
    workspaceOpen: {
      open: async () => {
        throw new Error("permission-denied");
      },
      reveal: async () => {}
    },
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();

  await act(async () => {
    root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-text" })).toHaveLength(1);

  await act(async () => {
    button(root, "Open")?.props.onClick();
  });
  await settle();

  const notice = root.root.findByProps({ "data-testid": "m1-chat-files-notice" });
  expect(visibleText(notice).trim()).toBe("That could not be opened.");
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-text" })).toHaveLength(0);
  root.unmount();
});

test("a saved-folder open refusal asks for re-approval", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: {
      list: async () => FILES_ENTRIES,
      read: async () => NOTES_FILE,
      preview: async () => textPreview(NOTES_FILE)
    },
    workspaceOpen: {
      open: async () => {
        throw new Error("agent-workspace-approval-required");
      },
      reveal: async () => {}
    },
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  await act(async () => {
    root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Open")?.props.onClick();
  });
  await settle();

  const notice = root.root.findByProps({ "data-testid": "m1-chat-files-notice" });
  expect(visibleText(notice).trim()).toBe("Approve this folder again to let Cottage use it.");
  root.unmount();
});

test("switching conversation closes the Files panel", async () => {
  const listed: string[] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([
      filesRecord("chat-newer", "Newer notes", "2026-12-07T10:00:00.000Z", 2),
      filesRecord("chat-older", "Older notes", "2026-12-06T09:00:00.000Z", 2)
    ]),
    workspace: {
      list: async (conversationId) => {
        listed.push(conversationId);
        return FILES_ENTRIES;
      },
      read: unusedRead,
      preview: unusedPreview
    },
    now: () => NOW
  });
  await settle();

  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-sheet" })).toHaveLength(1);
  expect(listed).toEqual(["chat-newer"]);

  await act(async () => {
    button(root, "Open thread Older notes")?.props.onClick();
  });
  await settle(SURFACE_EXIT_MS);

  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-sheet" })).toHaveLength(0);
  root.unmount();
});

/** A workspace port whose reads are answered by hand, in any order. */
type DeferredRead = {
  conversationId: string;
  resolve: (entries: readonly WorkspaceEntry[]) => void;
  reject: (error: unknown) => void;
};

function deferredWorkspace(): {
  port: WorkspacePort;
  reads: DeferredRead[];
} {
  const reads: DeferredRead[] = [];
  const port: WorkspacePort = {
    list: (conversationId) =>
      new Promise<readonly WorkspaceEntry[]>((resolve, reject) => {
        reads.push({ conversationId, resolve, reject });
      }),
    read: unusedRead,
    preview: unusedPreview
  };
  return { port, reads };
}

async function answerRead(
  reads: readonly DeferredRead[],
  index: number,
  entries: readonly WorkspaceEntry[]
): Promise<void> {
  await act(async () => {
    reads[index]?.resolve(entries);
    await Promise.resolve();
  });
}

async function refuseRead(reads: readonly DeferredRead[], index: number): Promise<void> {
  await act(async () => {
    reads[index]?.reject(new Error("agent-not-started"));
    await Promise.resolve();
  });
}

test("a slow earlier read never overwrites a newer one for the same chat", async () => {
  const { port, reads } = deferredWorkspace();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: port,
    now: () => NOW
  });
  await settle();

  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(reads).toHaveLength(1);

  // Refresh asks for the same folder again, and this read answers first.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-chat-files-refresh" }).props.onClick();
  });
  expect(reads).toHaveLength(2);
  await answerRead(reads, 1, FILES_ENTRIES);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);

  // The older read answers last with a folder that is now out of date.
  await answerRead(reads, 0, []);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(text(root)).not.toContain("No files yet");
  root.unmount();
});

test("a read for the chat we left never replaces the open chat's rows", async () => {
  const { port, reads } = deferredWorkspace();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([
      filesRecord("chat-a", "Chat A", "2026-12-07T10:00:00.000Z", 2),
      filesRecord("chat-b", "Chat B", "2026-12-06T09:00:00.000Z", 2)
    ]),
    workspace: port,
    now: () => NOW
  });
  await settle();

  // A's read goes out and is held.
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(reads.map((read) => read.conversationId)).toEqual(["chat-a"]);

  // B opens its own sheet and answers with rows.
  await act(async () => {
    button(root, "Open thread Chat B")?.props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(reads.map((read) => read.conversationId)).toEqual(["chat-a", "chat-b"]);
  await answerRead(reads, 1, FILES_ENTRIES);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);

  // A answers last while B is open. B keeps its rows, and nothing re-reads.
  await answerRead(reads, 0, []);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(text(root)).not.toContain("No files yet");
  expect(text(root)).not.toContain("Reading the folder…");
  expect(reads).toHaveLength(2);
  root.unmount();
});

test("a failed read for the chat we left never blanks the open chat", async () => {
  const { port, reads } = deferredWorkspace();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([
      filesRecord("chat-a", "Chat A", "2026-12-07T10:00:00.000Z", 2),
      filesRecord("chat-b", "Chat B", "2026-12-06T09:00:00.000Z", 2)
    ]),
    workspace: port,
    now: () => NOW
  });
  await settle();

  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Open thread Chat B")?.props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  await answerRead(reads, 1, FILES_ENTRIES);

  // A refuses after B is on screen. B keeps its rows and says nothing.
  await refuseRead(reads, 0);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(text(root)).not.toContain("This chat's files aren't on this device.");
  expect(reads).toHaveLength(2);
  root.unmount();
});

test("reopening after a switch cannot be emptied by the first read", async () => {
  const { port, reads } = deferredWorkspace();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([
      filesRecord("chat-newer", "Newer notes", "2026-12-07T10:00:00.000Z", 2),
      filesRecord("chat-older", "Older notes", "2026-12-06T09:00:00.000Z", 2)
    ]),
    workspace: port,
    now: () => NOW
  });
  await settle();

  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(reads.map((read) => read.conversationId)).toEqual(["chat-newer"]);

  // Away and back: the first, still pending read belongs to the visit before.
  await act(async () => {
    button(root, "Open thread Older notes")?.props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Open thread Newer notes")?.props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(reads.map((read) => read.conversationId)).toEqual(["chat-newer", "chat-newer"]);

  // The new visit answers with the real folder; the old visit answers after it.
  await answerRead(reads, 1, FILES_ENTRIES);
  expect(text(root)).toContain("renewal-notes.md");
  await answerRead(reads, 0, []);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(text(root)).not.toContain("No files yet");
  root.unmount();
});

test("a settled run refreshes the open panel exactly once", async () => {
  let listCalls = 0;
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: {
      list: async () => {
        listCalls += 1;
        return FILES_ENTRIES;
      },
      read: unusedRead,
      preview: unusedPreview
    },
    now: () => NOW
  });
  await settle();

  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(listCalls).toBe(1);

  // One turn emits several busy edges; it still earns one read.
  await submit(root, "Write the notes to a file");
  await settle(20);
  expect(listCalls).toBe(2);
  root.unmount();
});

test("a run that settles while the panel is closed reads nothing", async () => {
  let listCalls = 0;
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: {
      list: async () => {
        listCalls += 1;
        return FILES_ENTRIES;
      },
      read: unusedRead,
      preview: unusedPreview
    },
    now: () => NOW
  });
  await settle();

  await submit(root, "Write the notes to a file");
  await settle(20);
  expect(listCalls).toBe(0);

  // The open is the read: it covers everything the run wrote.
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(listCalls).toBe(1);
  root.unmount();
});

test("a refused reveal is reported in the panel and keeps the list", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: { list: async () => FILES_ENTRIES, read: unusedRead, preview: unusedPreview },
    workspaceOpen: {
      open: async () => {},
      reveal: async () => {
        throw new Error("denied");
      }
    },
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();

  await act(async () => {
    root.root.findByProps({ "aria-label": "Show drafts in folder" }).props.onClick();
  });
  await settle();

  const notice = root.root.findByProps({ "data-testid": "m1-chat-files-notice" });
  expect(visibleText(notice).trim()).toBe("That file could not be shown in its folder.");
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  root.unmount();
});

/** A workspace port whose file reads are answered by hand, in any order. */
type DeferredFileRead = {
  conversationId: string;
  path: string;
  resolve: (file: WorkspaceFile | WorkspacePreview) => void;
  reject: (error: unknown) => void;
};

function deferredPreviewWorkspace(entries: readonly WorkspaceEntry[]): {
  port: WorkspacePort;
  reads: DeferredFileRead[];
} {
  const reads: DeferredFileRead[] = [];
  const port: WorkspacePort = {
    list: async () => entries,
    read: (conversationId, path) =>
      new Promise<WorkspaceFile>((resolve, reject) => {
        reads.push({
          conversationId,
          path,
          resolve: (file) => resolve(file as WorkspaceFile),
          reject
        });
      }),
    preview: (conversationId, path) =>
      new Promise<WorkspacePreview>((resolve, reject) => {
        reads.push({
          conversationId,
          path,
          resolve: (file) => resolve(file as WorkspacePreview),
          reject
        });
      })
  };
  return { port, reads };
}

async function answerPreviewRead(
  reads: readonly DeferredFileRead[],
  index: number,
  file: WorkspaceFile
): Promise<void> {
  await act(async () => {
    reads[index]?.resolve(textPreview(file));
    await Promise.resolve();
  });
}

async function refuseFileRead(reads: readonly DeferredFileRead[], index: number): Promise<void> {
  await act(async () => {
    reads[index]?.reject(new Error("not-utf8"));
    await Promise.resolve();
  });
}

test("a file previews in place, reading the exact path the row named", async () => {
  const reads: { conversationId: string; path: string }[] = [];
  const opened: string[] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: {
      list: async () => FILES_ENTRIES,
      read: async (conversationId, path) => {
        reads.push({ conversationId, path });
        return NOTES_FILE;
      },
      preview: async (_conversationId, path) => {
        reads.push({ conversationId: _conversationId, path });
        return textPreview(NOTES_FILE);
      }
    },
    workspaceOpen: {
      open: async (path) => {
        opened.push(path);
      },
      reveal: async () => {}
    },
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();

  await act(async () => {
    root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick();
  });
  await settle();

  expect(reads).toEqual([
    { conversationId: AGENT_CONVERSATION, path: "/workspace/agent/renewal-notes.md" }
  ]);
  expect(opened).toEqual([]);
  expect(text(root)).toContain("Clause 4.2 stands.");
  expect(text(root)).toContain("Read-only preview.");
  expect(root.root.findByProps({ "data-testid": "m1-chat-files-preview-path" }).props.title).toBe(
    "/workspace/agent/renewal-notes.md"
  );

  await act(async () => {
    button(root, "Open")?.props.onClick();
  });
  await settle();
  expect(opened).toEqual(["/workspace/agent/renewal-notes.md"]);
  root.unmount();
});

test("back returns to the listing without reading anything again", async () => {
  const reads: string[] = [];
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: {
      list: async () => FILES_ENTRIES,
      read: async (_conversationId, path) => {
        reads.push(path);
        return NOTES_FILE;
      },
      preview: async (_conversationId, path) => {
        reads.push(path);
        return textPreview(NOTES_FILE);
      }
    },
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  await act(async () => {
    root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(0);

  await act(async () => {
    button(root, "Back to files")?.props.onClick();
  });
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-text" })).toHaveLength(0);
  expect(reads).toEqual(["/workspace/agent/renewal-notes.md"]);
  root.unmount();
});

test("closing the sheet retires a held preview read", async () => {
  const { port, reads } = deferredPreviewWorkspace(FILES_ENTRIES);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: port,
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  await act(async () => {
    root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick();
  });
  await settle();
  expect(reads).toHaveLength(1);
  expect(text(root)).toContain("Reading the file…");

  // Close while the read is still held, let the exit finish, then reopen.
  await act(async () => {
    root.root.findByProps({ "aria-label": "Close" }).props.onClick();
  });
  await settle(SURFACE_EXIT_MS);
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);

  // The closed preview's read answers last and must not reopen it.
  await answerPreviewRead(reads, 0, NOTES_FILE);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-text" })).toHaveLength(0);
  expect(text(root)).not.toContain("Clause 4.2 stands.");
  root.unmount();
});

test("a held preview for one chat never paints in another", async () => {
  const { port, reads } = deferredPreviewWorkspace(FILES_ENTRIES);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([
      filesRecord("chat-a", "Chat A", "2026-12-07T10:00:00.000Z", 2),
      filesRecord("chat-b", "Chat B", "2026-12-06T09:00:00.000Z", 2)
    ]),
    workspace: port,
    now: () => NOW
  });
  await settle();

  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  await act(async () => {
    root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick();
  });
  await settle();
  expect(reads.map((read) => read.conversationId)).toEqual(["chat-a"]);

  await act(async () => {
    button(root, "Open thread Chat B")?.props.onClick();
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);

  await answerPreviewRead(reads, 0, NOTES_FILE);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-file" })).toHaveLength(2);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-files-preview-text" })).toHaveLength(0);
  expect(text(root)).not.toContain("Clause 4.2 stands.");
  root.unmount();
});

test("a refused file read says the preview is unavailable and keeps Open", async () => {
  const { port, reads } = deferredPreviewWorkspace(FILES_ENTRIES);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspace: port,
    now: () => NOW
  });
  await settle();
  await act(async () => {
    button(root, "Files from this thread")?.props.onClick();
  });
  await settle();
  await act(async () => {
    root.root.findByProps({ "aria-label": "Preview renewal-notes.md" }).props.onClick();
  });
  await settle();

  await refuseFileRead(reads, 0);
  const unavailable = root.root.findAllByProps({
    "data-testid": "m1-chat-files-preview-unavailable"
  });
  expect(unavailable.length).toBeGreaterThan(0);
  expect(visibleText(unavailable[0]!)).toContain("This file can't be shown here. Open it instead.");
  expect(button(root, "Open")).toBeDefined();
  root.unmount();
});

/**
 * The destination is a page, so the shell owns what a page owns: the chat goes
 * inert underneath, the skip link leads to the page's heading, and the active
 * rail row is the way back on a desktop where no Back control is drawn.
 */
test("the Connectors destination inerts the chat, leads with the skip link, and toggles back", async () => {
  const focused: string[] = [];
  const attributes = new Map<string, string>();
  let root!: ReactTestRenderer;

  await act(async () => {
    root = create(
      <M1Chat
        auth={signedInAuth()}
        connectorsAvailable
        storage={null}
        conversationStorage={null}
      />,
      {
        createNodeMock: (element: { type?: unknown; props?: Record<string, unknown> }) => {
          const props = element.props ?? {};
          const testId = props["data-testid"];
          if (testId === "m1-chat-column") {
            return {
              setAttribute: (name: string, value: string) => attributes.set(name, value),
              removeAttribute: (name: string) => attributes.delete(name)
            };
          }
          if (element.type !== "button") return null;
          const key =
            typeof testId === "string"
              ? testId
              : typeof props["aria-label"] === "string"
                ? (props["aria-label"] as string)
                : null;
          if (key === null) return null;
          return { focus: () => focused.push(key), isConnected: true };
        }
      }
    );
  });

  const row = () => root.root.findByProps({ "data-testid": "m1-sidebar-connectors" });
  const trigger = {
    focus: () => focused.push("m1-sidebar-connectors"),
    isConnected: true
  };

  await act(async () => row().props.onClick({ currentTarget: trigger }));
  await settle();

  expect(root.root.findByProps({ "data-testid": "m1-connectors-page" })).toBeDefined();
  expect(attributes.get("inert")).toBe("");
  expect(attributes.get("aria-hidden")).toBe("true");
  expect(row().props["aria-current"]).toBe("page");
  expect(
    root.root.findByProps({ "data-testid": "m1-new-chat" }).props["aria-current"]
  ).toBeUndefined();

  const skip = root.root.findByProps({ "data-testid": "m1-skip-link" });
  expect(skip.props.href).toBe("#m1-connectors-title");
  expect(visibleText(skip)).toContain("Skip to connectors");
  expect(root.root.findByProps({ "data-testid": "m1-connectors-title" }).props.id).toBe(
    "m1-connectors-title"
  );

  await act(async () => row().props.onClick({ currentTarget: trigger }));
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-connectors-page" })).toHaveLength(0);
  expect(attributes.has("inert")).toBe(false);
  expect(attributes.has("aria-hidden")).toBe(false);
  expect(focused.at(-1)).toBe("m1-sidebar-connectors");
  expect(root.root.findByProps({ "data-testid": "m1-new-chat" }).props["aria-current"]).toBe(
    "page"
  );

  root.unmount();
});

test("the Hosts destination inerts the chat, leads with the skip link, and toggles back", async () => {
  const focused: string[] = [];
  const attributes = new Map<string, string>();
  let root!: ReactTestRenderer;

  await act(async () => {
    root = create(<M1Chat auth={signedInAuth()} storage={null} conversationStorage={null} />, {
      createNodeMock: (element: { type?: unknown; props?: Record<string, unknown> }) => {
        const props = element.props ?? {};
        const testId = props["data-testid"];
        if (testId === "m1-chat-column") {
          return {
            setAttribute: (name: string, value: string) => attributes.set(name, value),
            removeAttribute: (name: string) => attributes.delete(name)
          };
        }
        if (element.type !== "button") return null;
        const key =
          typeof testId === "string"
            ? testId
            : typeof props["aria-label"] === "string"
              ? (props["aria-label"] as string)
              : null;
        if (key === null) return null;
        return { focus: () => focused.push(key), isConnected: true };
      }
    });
  });

  const row = () => root.root.findByProps({ "data-testid": "m1-sidebar-hosts" });
  const trigger = { focus: () => focused.push("m1-sidebar-hosts"), isConnected: true };

  await act(async () => row().props.onClick({ currentTarget: trigger }));
  await settle();

  expect(root.root.findByProps({ "data-testid": "m1-hosts-page" })).toBeDefined();
  expect(attributes.get("inert")).toBe("");
  expect(attributes.get("aria-hidden")).toBe("true");
  expect(row().props["aria-current"]).toBe("page");

  const skip = root.root.findByProps({ "data-testid": "m1-skip-link" });
  expect(skip.props.href).toBe("#m1-hosts-title");
  expect(visibleText(skip)).toContain("Skip to devices");

  await act(async () => row().props.onClick({ currentTarget: trigger }));
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-hosts-page" })).toHaveLength(0);
  expect(attributes.has("inert")).toBe(false);
  expect(focused.at(-1)).toBe("m1-sidebar-hosts");

  root.unmount();
});

/** Android Back is the app's: it closes the top place and never exits here. */
function closeTopLayer(): boolean {
  let handled = false;
  act(() => {
    handled = appBackStack.back();
  });
  return handled;
}

test("system Back closes Settings and returns to the chat", async () => {
  while (appBackStack.back()) {
    // Start from the chat, not from a layer an earlier test left registered.
  }
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    now: () => NOW
  });

  await openSettings(root);
  expect(root.root.findByProps({ "data-testid": "m1-settings-page" })).toBeDefined();
  expect(appBackStack.size()).toBe(1);

  expect(closeTopLayer()).toBe(true);
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(0);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-skip-link" }))).toBe(
    "Skip to thread"
  );
  expect(appBackStack.size()).toBe(0);
  root.unmount();
});

test("system Back closes Connectors and returns to the chat", async () => {
  while (appBackStack.back()) {
    // Start from the chat.
  }
  const root = await render({
    connectorsAvailable: true,
    storage: null,
    conversationStorage: null
  });

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-sidebar-connectors" }).props.onClick({
      currentTarget: null
    });
  });
  await settle();
  expect(root.root.findByProps({ "data-testid": "m1-connectors-page" })).toBeDefined();
  expect(appBackStack.size()).toBe(1);

  expect(closeTopLayer()).toBe(true);
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-connectors-page" })).toHaveLength(0);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-skip-link" }))).toBe(
    "Skip to thread"
  );
  expect(appBackStack.size()).toBe(0);
  root.unmount();
});

test("system Back closes a project and returns to the chat", async () => {
  while (appBackStack.back()) {
    // Start from the chat.
  }
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: projectHistory([], [PROJECT_A]),
    now: () => NOW
  });

  await openProjectPage(root, "Pilot renewal");
  expect(root.root.findByProps({ "data-testid": "m1-project-page-slot" })).toBeDefined();
  expect(appBackStack.size()).toBe(1);

  expect(closeTopLayer()).toBe(true);
  await settle();

  expect(root.root.findAllByProps({ "data-testid": "m1-project-page-slot" })).toHaveLength(0);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-skip-link" }))).toBe(
    "Skip to thread"
  );
  expect(appBackStack.size()).toBe(0);
  root.unmount();
});

test("system Back closes a drawer opened over Settings before the page", async () => {
  while (appBackStack.back()) {
    // Start from the chat.
  }
  const originalWindow = Reflect.get(globalThis, "window");
  Reflect.set(globalThis, "window", {
    location: { href: "http://localhost/", pathname: "/", search: "", hash: "" },
    matchMedia: (query: string) => ({
      matches: query.startsWith("(max-width"),
      addEventListener: () => {},
      removeEventListener: () => {}
    }),
    addEventListener: () => {},
    removeEventListener: () => {}
  });

  try {
    const root = await render({
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null,
      now: () => NOW
    });
    expect(root.root.findByType("main").props["data-m1-edge-swipe"]).toBe("");

    // The account menu lives in the drawer footer on a phone.
    await act(async () => {
      button(root, "Open sidebar")?.props.onClick();
    });
    await settle();
    await openSettings(root);
    expect(root.root.findByProps({ "data-testid": "m1-settings-page" })).toBeDefined();

    // The drawer registers above the page, so it is the first to close.
    await act(async () => {
      button(root, "Open sidebar")?.props.onClick();
    });
    await settle();
    expect(appBackStack.size()).toBe(2);

    expect(closeTopLayer()).toBe(true);
    await settle();

    expect(root.root.findByProps({ "data-testid": "m1-settings-page" })).toBeDefined();
    expect(appBackStack.size()).toBe(1);

    expect(closeTopLayer()).toBe(true);
    await settle();
    expect(root.root.findAllByProps({ "data-testid": "m1-settings-page" })).toHaveLength(0);
    await act(async () => root.unmount());
  } finally {
    Reflect.set(globalThis, "window", originalWindow);
  }
});

/* ------------------------------------------------------------------------- *
 * Remote conversations
 *
 * A project with a saved remote target sends through the seven remote
 * commands instead of the local ones. The event source is the same, so the
 * transcript renders exactly as it does for a local run.
 * ------------------------------------------------------------------------- */

interface RemoteCalls {
  hosts: number;
  connect: Array<{ conversationId: string } & RemoteConnectOptions>;
  prompt: Array<{ conversationId: string; text: string }>;
  cancel: string[];
  disconnect: string[];
  stop: string[];
  fsList: Array<{ conversationId: string; path: string }>;
  permissionReply: Array<{
    conversationId: string;
    requestId: string;
    approved: boolean;
    remember: boolean;
  }>;
  rulesList: string[];
  ruleAdd: Array<{ conversationId: string; command: string; effect: RemoteRuleEffect }>;
  ruleRevoke: Array<{ conversationId: string; id: string }>;
}

function fakeRemoteCommands(
  options: {
    /** The session ids `connect` hands out, oldest first. */
    readonly sessions?: readonly string[];
    /** The code `cancel` rejects with, when the session is already gone. */
    readonly cancelCode?: string;
    /** The code the first `promptFailures` prompts reject with. */
    readonly promptCode?: string;
    readonly promptFailures?: number;
    /** The rules the host keeps. */
    readonly rules?: readonly RemoteRuleView[];
  } = {}
): { remote: AgentRemoteCommands; calls: RemoteCalls } {
  const sessions = [...(options.sessions ?? ["ses_remote_1", "ses_remote_2", "ses_remote_3"])];
  const calls: RemoteCalls = {
    hosts: 0,
    connect: [],
    prompt: [],
    cancel: [],
    disconnect: [],
    stop: [],
    fsList: [],
    permissionReply: [],
    rulesList: [],
    ruleAdd: [],
    ruleRevoke: []
  };
  let opened = 0;
  let promptFailures = options.promptFailures ?? 0;
  const remote: AgentRemoteCommands = {
    async hosts() {
      calls.hosts += 1;
      return [{ alias: "studio", hostname: "studio.example", user: "reader", port: 22 }];
    },
    async connect(conversationId, connectOptions) {
      calls.connect.push({ conversationId, ...connectOptions });
      const sessionId = sessions[opened] ?? `ses_remote_${opened + 1}`;
      opened += 1;
      return {
        conversationId,
        sessionId,
        alias: connectOptions.alias,
        workspace: connectOptions.workspace ?? "/workspace",
        installed: false
      };
    },
    async disconnect(conversationId) {
      calls.disconnect.push(conversationId);
    },
    async fsList(conversationId, path) {
      calls.fsList.push({ conversationId, path });
      return [];
    },
    async prompt(conversationId, text) {
      calls.prompt.push({ conversationId, text });
      if (options.promptCode !== undefined && promptFailures > 0) {
        promptFailures -= 1;
        throw new Error(options.promptCode);
      }
      return { accepted: true };
    },
    async cancel(conversationId) {
      // Recorded before the refusal, so a test can tell "called and refused"
      // from "never called at all".
      calls.cancel.push(conversationId);
      if (options.cancelCode !== undefined) throw new Error(options.cancelCode);
      return { cancelled: true };
    },
    async stop(conversationId) {
      calls.stop.push(conversationId);
      return { stopped: true };
    },
    async permissionReply(conversationId, requestId, approved, remember) {
      calls.permissionReply.push({ conversationId, requestId, approved, remember });
      return true;
    },
    async rulesList(conversationId) {
      calls.rulesList.push(conversationId);
      return [...(options.rules ?? [])];
    },
    async ruleAdd(conversationId, command, effect) {
      calls.ruleAdd.push({ conversationId, command, effect });
      return [...(options.rules ?? [])];
    },
    async ruleRevoke(conversationId, id) {
      calls.ruleRevoke.push({ conversationId, id });
      return { removed: true, rules: [] };
    }
  };
  return { remote, calls };
}

const REMOTE_PATH = "/home/reader/pilot";

/** A project chat whose project was pointed at a host before the app opened. */
function remoteHistoryFixture(messages: readonly Message[] = AGENT_RECORD_MESSAGES): {
  storage: MemoryStorage;
  history: M1ChatHistory;
} {
  const storage = new MemoryStorage();
  setRemoteTarget(storage, PROJECT_A.id, { alias: "studio", path: REMOTE_PATH });
  const record: ConversationRecord = { ...agentRecord(messages), projectId: PROJECT_A.id };
  return { storage, history: projectHistory([record], [PROJECT_A]) };
}

test("a remote project opens the host session with the transcript, before it prompts", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands, calls } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Draft the renewal note");
  await settle();

  // Nothing local is asked: the helper owns the run on the other host.
  expect(calls.status).toBe(0);
  expect(calls.start).toHaveLength(0);
  expect(calls.consent).toHaveLength(0);
  expect(calls.prompt).toHaveLength(0);

  expect(remoteCalls.connect).toHaveLength(1);
  expect(remoteCalls.connect[0]).toMatchObject({
    conversationId: AGENT_CONVERSATION,
    alias: "studio",
    workspace: REMOTE_PATH,
    proxyUrl: M1_PROXY_URL,
    history: [
      { role: "user", text: "What changed in the notes?" },
      { role: "assistant", text: "The notes are unchanged so far." }
    ]
  });
  expect(remoteCalls.connect[0]?.model).toBe("gpt-oss-120b");
  expect(remoteCalls.prompt).toEqual([
    { conversationId: AGENT_CONVERSATION, text: "Draft the renewal note" }
  ]);
  root.unmount();
});

test("the first remote turn says it is setting up the machine while connecting", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const gated: AgentRemoteCommands = {
    ...remote,
    async connect(conversationId, options) {
      const info = await remote.connect(conversationId, options);
      await gate;
      return info;
    }
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands), remote: gated },
    now: () => NOW
  });
  await settle();

  await submit(root, "Draft the renewal note");
  await act(async () => {
    await Promise.resolve();
  });
  expect(text(root)).toContain("Setting up this machine…");
  expect(remoteCalls.connect).toHaveLength(1);
  expect(remoteCalls.prompt).toHaveLength(0);

  await act(async () => {
    release();
  });
  await settle();
  expect(text(root)).not.toContain("Setting up this machine…");
  expect(remoteCalls.prompt).toEqual([
    { conversationId: AGENT_CONVERSATION, text: "Draft the renewal note" }
  ]);
  root.unmount();
});

test("the history a remote session starts with skips partial replies and the prompt", async () => {
  const partial = {
    id: "agent-assistant-half",
    conversationId: AGENT_CONVERSATION,
    role: "assistant" as const,
    text: "Half a repl",
    createdAt: "2026-12-07T09:13:02.000Z",
    deviceId: "device",
    status: "partial"
  } as unknown as Message;
  const { storage, history } = remoteHistoryFixture([
    AGENT_RECORD_MESSAGES[0]!,
    AGENT_RECORD_MESSAGES[1]!,
    partial,
    { ...AGENT_RECORD_MESSAGES[0]!, id: "agent-user-2", text: "And the dates?" },
    {
      ...AGENT_RECORD_MESSAGES[1]!,
      id: "agent-assistant-2",
      text: "The dates hold.",
      thinking: [{ text: "checking", startedAt: "2026-12-07T09:13:03.000Z", endedAt: null }]
    }
  ]);
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Now the budget");
  await settle();

  // Text only, in order, with no half-saved reply and no repeat of the
  // question being sent now.
  expect(remoteCalls.connect[0]?.history).toEqual([
    { role: "user", text: "What changed in the notes?" },
    { role: "assistant", text: "The notes are unchanged so far." },
    { role: "user", text: "And the dates?" },
    { role: "assistant", text: "The dates hold." }
  ]);
  root.unmount();
});

test("a lost remote session reconnects once with the same history and resends the prompt", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Draft the renewal note");
  await settle();
  expect(remoteCalls.connect).toHaveLength(1);

  await act(async () => {
    source.emit("agent://error", {
      conversationId: AGENT_CONVERSATION,
      sessionId: "ses_remote_1",
      code: "agent-remote-session-gone",
      message: "the session closed"
    });
  });
  await settle();

  expect(remoteCalls.connect).toHaveLength(2);
  expect(remoteCalls.connect[1]?.history).toEqual(remoteCalls.connect[0]?.history);
  expect(remoteCalls.prompt).toEqual([
    { conversationId: AGENT_CONVERSATION, text: "Draft the renewal note" },
    { conversationId: AGENT_CONVERSATION, text: "Draft the renewal note" }
  ]);

  // A second loss in the same turn is reported, not retried again.
  await act(async () => {
    source.emit("agent://error", {
      conversationId: AGENT_CONVERSATION,
      sessionId: "ses_remote_2",
      code: "agent-remote-session-gone",
      message: "the session closed"
    });
  });
  await settle();

  expect(remoteCalls.connect).toHaveLength(2);
  expect(remoteCalls.prompt).toHaveLength(2);
  expect(text(root)).toContain("The remote session ended.");
  root.unmount();
});

test("a remote prompt rejected because the session ended reconnects once and resends", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands({
    promptCode: "agent-remote-session-gone",
    promptFailures: 1
  });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Draft the renewal note");
  await settle();

  expect(remoteCalls.connect).toHaveLength(2);
  expect(remoteCalls.connect[1]?.history).toEqual(remoteCalls.connect[0]?.history);
  expect(remoteCalls.prompt).toEqual([
    { conversationId: AGENT_CONVERSATION, text: "Draft the renewal note" },
    { conversationId: AGENT_CONVERSATION, text: "Draft the renewal note" }
  ]);
  expect(remoteCalls.disconnect).toEqual([]);
  expect(text(root)).not.toContain("The remote session ended.");
  expect(text(root)).not.toContain("No reply");
  root.unmount();
});

test("a second remote prompt rejection reports the ended session after one retry", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands({
    promptCode: "agent-remote-session-gone",
    promptFailures: 2
  });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Draft the renewal note");
  await settle();

  expect(remoteCalls.connect).toHaveLength(2);
  expect(remoteCalls.prompt).toHaveLength(2);
  expect(remoteCalls.disconnect).toEqual([AGENT_CONVERSATION]);
  expect(text(root)).toContain("The remote session ended.");
  root.unmount();
});

test("a second remote turn reuses the open session instead of reconnecting", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "First step");
  await settle();

  await act(async () => {
    source.emit("agent://error", {
      conversationId: AGENT_CONVERSATION,
      sessionId: "ses_remote_1",
      code: "agent-run-failed",
      message: "pi exited"
    });
  });
  await settle();

  await submit(root, "Second step");
  await settle();

  // The session outlives one failed turn, so the next prompt rides it.
  expect(remoteCalls.connect).toHaveLength(1);
  expect(remoteCalls.prompt.map((call) => call.text)).toEqual(["First step", "Second step"]);
  root.unmount();
});

test("Stop on a remote turn cancels there and leaves the local cancel alone", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands, calls } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Draft the renewal note");
  await settle();

  await act(async () => {
    root.root.findByProps({ "aria-label": "Stop generating" }).props.onClick();
  });
  await settle();

  expect(remoteCalls.cancel).toEqual([AGENT_CONVERSATION]);
  expect(calls.cancel).toHaveLength(0);
  expect(remoteCalls.disconnect).toHaveLength(0);
  root.unmount();
});

test("Stop on a session that is already gone disconnects it", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands({
    cancelCode: "agent-remote-session-gone"
  });
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Draft the renewal note");
  await settle();

  await act(async () => {
    root.root.findByProps({ "aria-label": "Stop generating" }).props.onClick();
  });
  await settle();

  // Cancel was called and refused; the refusal is what proves the session gone.
  expect(remoteCalls.cancel).toEqual([AGENT_CONVERSATION]);
  expect(remoteCalls.disconnect).toEqual([AGENT_CONVERSATION]);
  root.unmount();
});

test("a remote permission answer goes to the host, not the local runtime", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands, calls } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Deploy the renewal note");
  await settle();
  expect(remoteCalls.prompt).toHaveLength(1);

  // The daemon asks; the card is the existing one, so the test only drives the
  // answer. The daemon says this command can be kept.
  await act(async () => {
    source.emit("agent://permission", {
      conversationId: AGENT_CONVERSATION,
      requestId: "ap-1",
      toolName: "bash",
      remoteAlias: "host",
      summary: "npm run deploy",
      timeoutMs: 120_000,
      deviceTool: false,
      canRemember: true
    });
  });
  await settle();
  // The card names the host it came from.
  expect(text(root)).toContain("From remote host");
  // A remote shell command can become one user rule.
  expect(hostButton(root, "Always")).toBeDefined();

  await act(async () => {
    hostButton(root, "Always")?.props.onClick();
  });
  await settle();

  expect(remoteCalls.permissionReply).toEqual([
    {
      conversationId: AGENT_CONVERSATION,
      requestId: "ap-1",
      approved: true,
      remember: true
    }
  ]);
  expect(calls.permissionReply).toHaveLength(0);
  expect(text(root)).not.toContain("The answer didn't reach Cottage.");
  root.unmount();
});

test("a remote permission answer that fails says so once and does not retry", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands, calls } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  remote.permissionReply = async (conversationId, requestId, approved, remember) => {
    remoteCalls.permissionReply.push({ conversationId, requestId, approved, remember });
    throw new Error("agent-remote-session");
  };
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Deploy the renewal note");
  await settle();

  await act(async () => {
    source.emit("agent://permission", {
      conversationId: AGENT_CONVERSATION,
      requestId: "ap-2",
      toolName: "bash",
      remoteAlias: "host",
      summary: "npm run deploy",
      timeoutMs: 120_000,
      deviceTool: false,
      canRemember: false
    });
  });
  await settle();
  await act(async () => {
    hostButton(root, "Once")?.props.onClick();
  });
  await settle();

  expect(remoteCalls.permissionReply).toHaveLength(1);
  expect(calls.permissionReply).toHaveLength(0);
  expect(text(root)).toContain("The answer didn't reach Cottage. Try again.");
  // The card went: the daemon holds the request, and a second click cannot
  // answer it.
  expect(hostButton(root, "Once")).toBeUndefined();
  root.unmount();
});

test("a remote write asks through the same card and answers the host", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands, calls } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Update the renewal note");
  await settle();
  expect(remoteCalls.prompt).toHaveLength(1);

  await act(async () => {
    source.emit("agent://permission", {
      conversationId: AGENT_CONVERSATION,
      requestId: "ap-3",
      remoteAlias: "host",
      toolName: "write",
      summary: `write ${REMOTE_PATH}/notes.md`,
      timeoutMs: 120_000,
      deviceTool: false,
      canRemember: false
    });
  });
  await settle();
  expect(text(root)).toContain(`write ${REMOTE_PATH}/notes.md`);
  expect(hostButton(root, "Always")).toBeUndefined();

  await act(async () => {
    hostButton(root, "Once")?.props.onClick();
  });
  await settle();

  expect(remoteCalls.permissionReply).toEqual([
    { conversationId: AGENT_CONVERSATION, requestId: "ap-3", approved: true, remember: false }
  ]);
  expect(calls.permissionReply).toHaveLength(0);
  root.unmount();
});

test("a remote card without a live remote target never answers the local runtime", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });

  await submit(root, "Update the renewal note");
  await settle();

  await act(async () => {
    source.emit("agent://permission", {
      conversationId: AGENT_CONVERSATION,
      requestId: "ap-9",
      toolName: "bash",
      summary: "npm run deploy",
      timeoutMs: 120_000,
      deviceTool: false,
      canRemember: false,
      remoteAlias: "studio"
    });
  });
  await settle();

  await act(async () => {
    hostButton(root, "Once")?.props.onClick();
  });
  await settle();

  expect(calls.permissionReply).toHaveLength(0);
  expect(text(root)).toContain("The answer didn't reach Cottage.");
  root.unmount();
});

test("a local write permission still answers the local runtime", async () => {
  const { commands, calls } = agentCommands({ running: true });
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    agent: agentFixture(commands, { source: source.source }),
    now: () => NOW
  });

  await submit(root, "Update the renewal note");
  await settle();
  const conversationId = calls.prompt[0]?.conversationId;

  await act(async () => {
    source.emit("agent://permission", {
      conversationId: AGENT_CONVERSATION,
      requestId: "request-4",
      toolName: "write",
      summary: "write notes.md",
      timeoutMs: 12_000,
      deviceTool: false,
      canRemember: false
    });
  });
  await settle();
  expect(hostButton(root, "Always")).toBeUndefined();

  await act(async () => {
    hostButton(root, "Once")?.props.onClick();
  });
  await settle();

  expect(calls.permissionReply).toEqual([
    { conversationId, requestId: "request-4", confirmed: true, remember: false }
  ]);
  expect(text(root)).not.toContain("The answer didn't reach Cottage.");
  root.unmount();
});

test("a denied remote write that fails to reach the host says so once", async () => {
  const { storage, history } = remoteHistoryFixture();
  const { commands, calls } = agentCommands({ running: false });
  const { remote, calls: remoteCalls } = fakeRemoteCommands();
  remote.permissionReply = async (conversationId, requestId, approved, remember) => {
    remoteCalls.permissionReply.push({ conversationId, requestId, approved, remember });
    throw new Error("agent-remote-session");
  };
  const source = fakeAgentSource();
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage,
    conversationStorage: null,
    history,
    agent: { ...agentFixture(commands, { source: source.source }), remote },
    now: () => NOW
  });
  await settle();

  await submit(root, "Update the renewal note");
  await settle();

  await act(async () => {
    source.emit("agent://permission", {
      conversationId: AGENT_CONVERSATION,
      requestId: "ap-4",
      remoteAlias: "host",
      toolName: "write",
      summary: `write ${REMOTE_PATH}/notes.md`,
      timeoutMs: 120_000,
      deviceTool: false,
      canRemember: false
    });
  });
  await settle();
  await act(async () => {
    hostButton(root, "Deny")?.props.onClick();
  });
  await settle();

  expect(remoteCalls.permissionReply).toEqual([
    { conversationId: AGENT_CONVERSATION, requestId: "ap-4", approved: false, remember: false }
  ]);
  expect(calls.permissionReply).toHaveLength(0);
  expect(text(root)).toContain("The answer didn't reach Cottage. Try again.");
  expect(hostButton(root, "Deny")).toBeUndefined();
  expect(hostButton(root, "Once")).toBeUndefined();
  root.unmount();
});

/* Memory chat wiring                                                         */

type MemorySendSeam = NonNullable<Parameters<typeof M1Chat>[0]["memorySend"]>;

function memoryRecordFixture(id: string, text: string): MemoryRecord {
  return {
    id,
    text,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  };
}

function memoryRepositoryFixture(memories: readonly MemoryRecord[]): {
  repository: MemoryRepository;
  marked: string[][];
  replaced: string[];
} {
  const marked: string[][] = [];
  const replaced: string[] = [];
  const repository: MemoryRepository = {
    async load() {
      return memories;
    },
    getSnapshot() {
      return memories;
    },
    subscribe() {
      return () => {};
    },
    async create() {
      return "memory-created";
    },
    async update() {},
    async remove() {},
    async clear() {},
    async replaceProfile(text) {
      replaced.push(text);
    },
    async markUsed(ids) {
      marked.push([...ids]);
    },
    dispose() {}
  };
  return { repository, marked, replaced };
}

function memorySendFixture(handler?: () => Promise<{ text: string; model: string }>): {
  send: MemorySendSeam;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  const send = (async (_client: unknown, context: unknown, model: string) => {
    calls.push(context);
    if (handler !== undefined) return handler();
    return { text: '{"profile":""}', model };
  }) as unknown as MemorySendSeam;
  return { send, calls };
}

function memoryHistory(
  initialRecords: readonly ConversationRecord[],
  repository: MemoryRepository
): M1ChatHistory {
  let records = [...initialRecords];
  const base = agentHistory([]);
  return {
    ...base,
    get records() {
      return records;
    },
    memory: repository,
    async appendMessage(conversation, message, options) {
      const existing = records.find((record) => record.id === conversation.id);
      if (existing !== undefined) {
        records = records.map((record) =>
          record.id === conversation.id
            ? { ...record, messages: [...record.messages, message] }
            : record
        );
        return;
      }
      records = [
        {
          ...conversation,
          ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
          messages: [message]
        },
        ...records
      ];
    },
    async removeMessage(conversationId, messageId) {
      records = records.map((record) =>
        record.id === conversationId
          ? { ...record, messages: record.messages.filter((message) => message.id !== messageId) }
          : record
      );
    }
  };
}

function memoryHistoryStore(
  initialRecords: readonly ConversationRecord[],
  repository: MemoryRepository
): { readonly history: M1ChatHistory } {
  let records = [...initialRecords];
  const snapshot = (): M1ChatHistory => ({
    ...agentHistory([]),
    records,
    memory: repository,
    async appendMessage(conversation, message, options) {
      const existing = records.find((record) => record.id === conversation.id);
      if (existing !== undefined) {
        records = records.map((record) =>
          record.id === conversation.id
            ? { ...record, messages: [...record.messages, message] }
            : record
        );
        return;
      }
      records = [
        {
          ...conversation,
          ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
          messages: [message]
        },
        ...records
      ];
    },
    async removeMessage(conversationId, messageId) {
      records = records.map((record) =>
        record.id === conversationId
          ? { ...record, messages: record.messages.filter((message) => message.id !== messageId) }
          : record
      );
    }
  });
  return {
    get history() {
      return snapshot();
    }
  };
}

async function withMemoryFlag<Result>(
  enabled: boolean,
  run: () => Promise<Result>
): Promise<Result> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>([
    [MEMORY_ENABLED_STORAGE_KEY, JSON.stringify({ schema: 1, enabled })]
  ]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      }
    }
  });
  try {
    return await run();
  } finally {
    if (descriptor === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", descriptor);
    }
  }
}

function memoryExchangeRecord(
  id: string,
  prompt: string,
  reply: string,
  at = "2026-11-27T09:00:00.000Z"
): ConversationRecord {
  return {
    id,
    title: prompt,
    model: "gpt-oss-120b",
    createdAt: at,
    messages: [
      {
        id: `${id}-user`,
        conversationId: id,
        role: "user",
        text: prompt,
        createdAt: at,
        deviceId: "device",
        status: "complete"
      },
      {
        id: `${id}-assistant`,
        conversationId: id,
        role: "assistant",
        text: reply,
        createdAt: new Date(Date.parse(at) + 1000).toISOString(),
        deviceId: "device",
        status: "complete",
        parentId: `${id}-user`
      }
    ]
  };
}

function memoryContexts() {
  const contexts: { role: string; content: string }[][] = [];
  const streamChat: typeof streamM1Chat = async (_client, context, model) => {
    contexts.push(
      context.map((message) => ({
        role: message.role,
        content: typeof message.content === "string" ? message.content : ""
      }))
    );
    return { text: "Fixture reply", model };
  };
  return { contexts, streamChat };
}

test("a fresh browser send injects the headed memory block when memory is on", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });

    await submit(root, "Which tea should I have?");
    await settle();

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.[0]?.role).toBe("system");
    expect(contexts[0]?.[0]?.content).toContain(MEMORY_BLOCK_HEADING);
    expect(contexts[0]?.[0]?.content).toContain("Drinks tea after lunch");
    expect(repo.marked).toContainEqual(["mem-tea"]);
    root.unmount();
  });
});

test("a browser send asking what the assistant knows about me injects stored memories", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch"),
      memoryRecordFixture("mem-city", "Lives in Lisbon")
    ]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });

    await submit(root, "what do you know about me");
    await settle();

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.[0]?.role).toBe("system");
    expect(contexts[0]?.[0]?.content).toContain(MEMORY_BLOCK_HEADING);
    expect(contexts[0]?.[0]?.content).toContain("Drinks tea after lunch");
    expect(contexts[0]?.[0]?.content).toContain("Lives in Lisbon");
    expect(repo.marked).toContainEqual(["mem-city", "mem-tea"]);
    root.unmount();
  });
});

test("memory off omits the memory block and skips extraction", async () => {
  await withMemoryFlag(false, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });

    await submit(root, "Which tea should I have?");
    await settle();

    expect(contexts[0]?.[0]?.content).not.toContain(MEMORY_BLOCK_HEADING);
    expect(repo.marked).toEqual([]);
    expect(memorySend.calls).toHaveLength(0);
    root.unmount();
  });
});

test("an unrelated query still injects the memory block and marks memories used", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([memoryRecordFixture("mem-city", "Lives in Lisbon")]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });

    await submit(root, "Explain quantum tunnelling");
    await settle();

    expect(contexts[0]?.[0]?.content).toContain(MEMORY_BLOCK_HEADING);
    expect(contexts[0]?.[0]?.content).toContain("Lives in Lisbon");
    expect(repo.marked).toEqual([["mem-city"]]);
    root.unmount();
  });
});

test("memory on with no stored memories leaves context unchanged", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });

    await submit(root, "what do you know about me");
    await settle();

    expect(contexts[0]?.[0]?.content).not.toContain(MEMORY_BLOCK_HEADING);
    expect(repo.marked).toEqual([]);
    root.unmount();
  });
});

test("queued sends include the memory block on the drain", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const manual = manualStream();
    const memorySend = memorySendFixture();
    const root = await render({
      connect: async () => connection,
      streamChat: manual.streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });

    await submit(root, "First question");
    await settle();
    await submit(root, "Second question about tea");
    expect(queueRows(root)).toEqual(["1 Second question about tea"]);

    await manual.finish(0, "First reply");
    expect(manual.contexts).toHaveLength(2);
    expect(manual.contexts[1]?.[0]?.content).toContain(MEMORY_BLOCK_HEADING);
    expect(manual.contexts[1]?.[0]?.content).toContain("Drinks tea after lunch");
    expect(repo.marked).toContainEqual(["mem-tea"]);
    await manual.finish(1, "Second reply");
    root.unmount();
  });
});

test("retry sends include the memory block", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const record = recordUnanswered("conv-retry", "Tea order retry");
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([record], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });

    await act(async () => {
      button(root, "Retry last turn")?.props.onClick();
      await Promise.resolve();
    });
    await settle();

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.[0]?.content).toContain(MEMORY_BLOCK_HEADING);
    expect(contexts[0]?.[0]?.content).toContain("Drinks tea after lunch");
    expect(repo.marked).toContainEqual(["mem-tea"]);
    root.unmount();
  });
});

test("edit-resend includes the memory block", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const record = memoryExchangeRecord("conv-edit", "Original prompt", "Original reply");
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([record], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });
    await settle();

    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick();
    });
    await act(async () => {
      root.root
        .findByProps({ "data-testid": "m1-edit-field" })
        .props.onChange({ target: { value: "Edited tea order" } });
    });
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
      await Promise.resolve();
    });
    await settle();

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.[0]?.content).toContain(MEMORY_BLOCK_HEADING);
    expect(contexts[0]?.[0]?.content).toContain("Drinks tea after lunch");
    expect(repo.marked).toContainEqual(["mem-tea"]);
    root.unmount();
  });
});

test("regenerate includes the memory block", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const { contexts, streamChat } = memoryContexts();
    const memorySend = memorySendFixture();
    const record = memoryExchangeRecord("conv-regen", "Tea order prompt", "Original reply");
    const root = await render({
      connect: async () => connection,
      streamChat,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([record], repo.repository),
      memorySend: memorySend.send,
      now: () => NOW
    });
    await settle();

    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
      await Promise.resolve();
    });
    await settle();

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.[0]?.content).toContain(MEMORY_BLOCK_HEADING);
    expect(contexts[0]?.[0]?.content).toContain("Drinks tea after lunch");
    expect(repo.marked).toContainEqual(["mem-tea"]);
    root.unmount();
  });
});

test("a deferred extraction does not delay the committed reply or idle UI", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([]);
    let release!: (value: { text: string; model: string }) => void;
    const deferred = new Promise<{ text: string; model: string }>((resolve) => {
      release = resolve;
    });
    const memorySend = memorySendFixture(() => deferred);
    const { streamChat } = memoryContexts();
    const store = memoryHistoryStore([], repo.repository);
    const auth = signedInAuth();
    const connectFixture = async () => connection;
    const clock = () => NOW;
    const element = (): ReactElement => (
      <M1Chat
        auth={auth}
        connect={connectFixture}
        streamChat={streamChat}
        storage={null}
        conversationStorage={null}
        history={store.history}
        memorySend={memorySend.send}
        now={clock}
      />
    );
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(element());
    });

    await submit(root, "Remember I like tea");
    await settle();
    await act(async () => {
      root.update(element());
    });

    expect(text(root)).toContain("Fixture reply");
    expect(root.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);
    expect(memorySend.calls).toHaveLength(1);
    expect(repo.replaced).toHaveLength(0);

    await act(async () => {
      release({
        text: '{"profile":"You drink tea after lunch."}',
        model: "gpt-oss-120b"
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(repo.replaced).toEqual(["You drink tea after lunch."]);
    root.unmount();
  });
});

test("a rejected extraction shows no notice and writes no console output", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([]);
    const memorySend = memorySendFixture(async () => {
      throw new Error("extraction failed with secret memory text");
    });
    const { streamChat } = memoryContexts();
    const store = memoryHistoryStore([], repo.repository);
    const auth = signedInAuth();
    const connectFixture = async () => connection;
    const clock = () => NOW;
    const element = (): ReactElement => (
      <M1Chat
        auth={auth}
        connect={connectFixture}
        streamChat={streamChat}
        storage={null}
        conversationStorage={null}
        history={store.history}
        memorySend={memorySend.send}
        now={clock}
      />
    );
    const spies = [
      spyOn(console, "log"),
      spyOn(console, "info"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "debug")
    ];
    try {
      let root!: ReactTestRenderer;
      await act(async () => {
        root = create(element());
      });

      await submit(root, "Remember I like tea");
      await settle();
      await act(async () => {
        root.update(element());
      });

      expect(text(root)).toContain("Fixture reply");
      expect(text(root)).not.toContain("secret memory text");
      expect(text(root)).not.toContain("Not saved");
      expect(text(root)).not.toContain("No reply");
      expect(repo.replaced).toHaveLength(0);
      expect(spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0)).toBe(0);
      root.unmount();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

test("a failed extraction leaves a conversation with a saved reply unchanged", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const memorySend = memorySendFixture(async () => {
      throw new Error("extraction failed");
    });
    const existing = memoryExchangeRecord(
      "conv-saved",
      "Earlier tea prompt",
      "Earlier saved reply"
    );
    const { streamChat } = memoryContexts();
    const store = memoryHistoryStore([existing], repo.repository);
    const auth = signedInAuth();
    const connectFixture = async () => connection;
    const clock = () => NOW;
    const element = (): ReactElement => (
      <M1Chat
        auth={auth}
        connect={connectFixture}
        streamChat={streamChat}
        storage={null}
        conversationStorage={null}
        history={store.history}
        memorySend={memorySend.send}
        now={clock}
      />
    );
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(element());
    });

    await submit(root, "Another tea question");
    await settle();
    await act(async () => {
      root.update(element());
    });

    expect(text(root)).toContain("Earlier saved reply");
    expect(text(root)).toContain("Fixture reply");
    expect(text(root)).not.toContain("No reply");
    expect(text(root)).not.toContain("Not saved");
    expect(repo.replaced).toHaveLength(0);
    root.unmount();
  });
});

test("a native agent start includes memory instructions only when enabled", async () => {
  for (const enabled of [true, false]) {
    await withMemoryFlag(enabled, async () => {
      const repo = memoryRepositoryFixture([
        memoryRecordFixture("mem-tea", "Drinks tea after lunch")
      ]);
      const { commands, calls } = agentCommands({ running: false });
      const source = fakeAgentSource();
      const memorySend = memorySendFixture();
      const root = await render({
        connect: async () => connection,
        streamChat: fixtureStream,
        storage: null,
        conversationStorage: null,
        history: memoryHistory([], repo.repository),
        memorySend: memorySend.send,
        agent: agentFixture(commands, { source: source.source }),
        now: () => NOW
      });

      await submit(root, "Tea time please");
      await settle();

      const instructions = calls.start[0]?.instructions ?? "";
      if (enabled) {
        expect(instructions).toContain(MEMORY_BLOCK_HEADING);
        expect(instructions).toContain("Drinks tea after lunch");
        expect(repo.marked).toContainEqual(["mem-tea"]);
      } else {
        expect(instructions).not.toContain(MEMORY_BLOCK_HEADING);
        expect(repo.marked).toEqual([]);
      }
      root.unmount();
    });
  }
});

test("the Memory settings tab receives the runtime memory repository", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const root = await render({
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null,
      history: memoryHistory([], repo.repository),
      memorySend: memorySendFixture().send,
      now: () => NOW
    });
    await openSettings(root);
    await selectSettingsTab(root, "memory");
    await settle();

    expect(text(root)).toContain("Drinks tea after lunch");
    root.unmount();
  });
});

test("empty or failed browser replies do not schedule extraction", async () => {
  await withMemoryFlag(true, async () => {
    for (const mode of ["empty", "failed"] as const) {
      const repo = memoryRepositoryFixture([]);
      const memorySend = memorySendFixture();
      const streamChat: typeof streamM1Chat = async (_client, _context, model) => {
        if (mode === "failed") throw new ChatFailure("timeout", "chat timed out");
        return { text: "   ", model };
      };
      const root = await render({
        connect: async () => connection,
        streamChat,
        storage: null,
        conversationStorage: null,
        history: memoryHistory([], repo.repository),
        memorySend: memorySend.send,
        now: () => NOW
      });

      await submit(root, "No reply expected");
      await settle();

      expect(memorySend.calls).toHaveLength(0);
      expect(repo.replaced).toHaveLength(0);
      root.unmount();
    }
  });
});

test("a settled native agent turn with a stored reply schedules extraction", async () => {
  await withMemoryFlag(true, async () => {
    const repo = memoryRepositoryFixture([
      memoryRecordFixture("mem-tea", "Drinks tea after lunch")
    ]);
    const memorySend = memorySendFixture();
    const { commands, calls } = agentCommands({ running: false });
    const source = fakeAgentSource();
    const agent = agentFixture(commands, { source: source.source });
    const auth = signedInAuth();
    const connectFixture = async () => connection;
    const clock = () => NOW;
    const streamChat: typeof streamM1Chat = async () => {
      throw new Error("agent mode must not use the chat stream");
    };
    const element = (records: readonly ConversationRecord[]): ReactElement => (
      <M1Chat
        auth={auth}
        connect={connectFixture}
        streamChat={streamChat}
        storage={null}
        conversationStorage={null}
        history={{ ...agentHistory(records), memory: repo.repository }}
        memorySend={memorySend.send}
        agent={agent}
        now={clock}
      />
    );

    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(element([agentRecord()]));
    });
    await settle();

    await submit(root, "Remember my tea");
    await settle();
    expect(calls.prompt).toHaveLength(1);

    await act(async () => {
      source.emit("agent://message", {
        conversationId: AGENT_CONVERSATION,
        messageId: "agent-assistant-live",
        role: "assistant",
        text: "Noted: tea",
        createdAt: "2026-12-07T09:14:03.000Z"
      });
    });
    await settle();

    const liveRowId = agentMessageRowId(AGENT_CONVERSATION, "agent-assistant-live");
    const stored = {
      id: liveRowId,
      conversationId: AGENT_CONVERSATION,
      role: "assistant" as const,
      text: "Noted: tea",
      createdAt: "2026-12-07T09:14:03.000Z",
      deviceId: "device",
      status: "complete" as const
    };
    await act(async () => {
      root.update(element([agentRecord([...AGENT_RECORD_MESSAGES, stored])]));
    });
    await settle();
    await act(async () => {
      source.emit("agent://settled", {
        conversationId: AGENT_CONVERSATION,
        sessionId: AGENT_START.sessionId,
        aborted: false
      });
    });
    await settle();
    await settle();

    expect(memorySend.calls).toHaveLength(1);
    expect(repo.replaced).toEqual([]);
    root.unmount();
  });
});

function planBilling(usage: "normal" | "low" | "exhausted" = "normal"): BillingPort {
  return {
    async getOverview() {
      return {
        kind: "ok" as const,
        overview: {
          plan: "free" as const,
          subscription: null,
          usage: { state: usage, resetsAt: null },
          plans: [
            {
              id: "free" as const,
              name: "Free",
              tagline: "Try Cottage",
              models: ["GPT-OSS"],
              prices: null
            },
            {
              id: "pro" as const,
              name: "Pro",
              tagline: "For everyday work",
              models: ["GPT-OSS"],
              prices: {
                USD: { monthlyMinor: 2900, yearlyMinor: 29900, taxIncluded: false },
                INR: { monthlyMinor: 353900, yearlyMinor: 3539900, taxIncluded: true }
              }
            }
          ],
          canPurchase: true,
          manageProvider: null,
          manageUrl: null
        }
      };
    },
    async checkout() {
      return { kind: "unknown" as const };
    }
  };
}

const CHAT_PLANS: readonly BillingPlan[] = [
  {
    id: "free",
    name: "Free",
    tagline: "Try Cottage",
    models: ["GPT-OSS"],
    prices: null
  },
  {
    id: "pro",
    name: "Pro",
    tagline: "For everyday work",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2"],
    prices: {
      USD: { monthlyMinor: 2900, yearlyMinor: 29900, taxIncluded: false },
      INR: { monthlyMinor: 353900, yearlyMinor: 3539900, taxIncluded: true }
    }
  },
  {
    id: "max",
    name: "Max",
    tagline: "For power users",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2", "Kimi K3.1 Pro", "GLM-5.3"],
    prices: {
      USD: { monthlyMinor: 9900, yearlyMinor: 99900, taxIncluded: false },
      INR: { monthlyMinor: 1207800, yearlyMinor: 12087900, taxIncluded: true }
    }
  },
  {
    id: "ultra",
    name: "Ultra",
    tagline: "For maximum throughput",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2", "Kimi K3.1 Pro", "GLM-5.3"],
    prices: {
      USD: { monthlyMinor: 19900, yearlyMinor: 199900, taxIncluded: false },
      INR: { monthlyMinor: 2427800, yearlyMinor: 24287900, taxIncluded: true }
    }
  }
];

const CHAT_TRIAL_END = "2027-01-08T10:30:00.000Z";
const CHAT_REWARD_END = "2027-01-16T09:30:00.000Z";

function chatSubscription(overrides: Partial<NonNullable<BillingOverview["subscription"]>> = {}) {
  return {
    plan: "pro" as const,
    status: "active" as const,
    billingCycle: "monthly" as const,
    currency: "USD" as const,
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: CHAT_TRIAL_END,
    cancelAtPeriodEnd: false,
    channel: "razorpay" as const,
    trialEndsAt: null,
    ...overrides
  };
}

function chatOverview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: CHAT_PLANS,
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    ...overrides
  };
}

function chatTrial(overrides: Partial<NonNullable<BillingOverview["trial"]>> = {}) {
  return {
    status: "active" as const,
    eligible: true,
    days: 7,
    plan: "pro" as const,
    consentVersion: "trial-2026-01",
    endsAt: CHAT_TRIAL_END,
    firstChargeAt: CHAT_TRIAL_END,
    ...overrides
  };
}

function chatTrialActive(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return chatOverview({
    plan: "pro",
    entitlementSource: "trial",
    trial: chatTrial(),
    subscription: chatSubscription({
      status: "trialing",
      cancelAtPeriodEnd: false,
      trialEndsAt: CHAT_TRIAL_END
    }),
    components: [{ source: "trial", plan: "pro", state: "normal", resetsAt: CHAT_TRIAL_END }],
    referral: {
      enabled: true,
      canClaim: false,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    },
    ...overrides
  });
}

function chatTrialCanceled(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return chatTrialActive({
    trial: chatTrial({ status: "canceled" }),
    subscription: chatSubscription({
      status: "trialing",
      cancelAtPeriodEnd: true,
      trialEndsAt: CHAT_TRIAL_END
    }),
    ...overrides
  });
}

function chatFreeReward(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return chatOverview({
    plan: "pro",
    entitlementSource: "reward",
    referral: {
      enabled: true,
      canClaim: false,
      rewards: [
        {
          id: "reward_active",
          days: 15,
          originalDays: 15,
          status: "active",
          endsAt: CHAT_REWARD_END
        }
      ],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    },
    components: [{ source: "reward", plan: "pro", state: "normal", resetsAt: CHAT_REWARD_END }],
    ...overrides
  });
}

function offerBilling(overview: BillingOverview): BillingPort {
  return {
    async getOverview() {
      return { kind: "ok" as const, overview };
    },
    async checkout() {
      return { kind: "unknown" as const };
    }
  };
}

test("an active Teams workspace shows a Teams plan row and opens the Teams plan summary", async () => {
  const detail = {
    workspace: {
      id: "ws-team-1",
      name: "Acme Team",
      role: "owner",
      createdAt: "2026-12-01T00:00:00.000Z"
    },
    subscription: {
      plan: "team",
      status: "active",
      seatCount: 3,
      billingCycle: "monthly",
      currency: "USD",
      perSeatMinor: 1000,
      amountMinor: 3000,
      baseMinor: 3000,
      taxMinor: 0,
      taxIncluded: false,
      currentPeriodEnd: "2027-01-21T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      trialEndsAt: null
    },
    members: [],
    invites: [],
    seats: { purchased: 3, occupied: 1, pendingInvites: 0, available: 2 }
  };
  const billing: BillingPort = {
    ...planBilling("low"),
    async getOverview() {
      return {
        kind: "ok",
        overview: {
          plan: "free",
          subscription: null,
          usage: { state: "low", resetsAt: null },
          plans: [],
          canPurchase: true,
          manageProvider: null,
          manageUrl: null,
          activeWorkspaceId: "ws-team-1",
          workspaces: [
            {
              id: "personal",
              kind: "personal",
              name: "Personal",
              role: null,
              seatCount: null,
              active: false
            },
            {
              id: "ws-team-1",
              kind: "team",
              name: "Acme Team",
              role: "owner",
              seatCount: 3,
              active: true
            }
          ]
        }
      };
    },
    team: {
      async getTeam() {
        return { kind: "ok", detail };
      }
    } as unknown as BillingTeamPort
  };
  const tree = await render({ billing, storage: null, conversationStorage: null });
  await settle();
  const row = tree.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Teams plan");
  expect(visibleText(row)).toContain("Manage");
  expect(visibleText(row)).not.toMatch(/Free plan|Upgrade/);
  expect(tree.root.findAllByProps({ "data-testid": "m1-usage-notice" })).toHaveLength(0);
  await act(async () => {
    row.props.onClick({ currentTarget: null });
  });
  await settle();
  expect(tree.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(1);
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-team-plan-status" }))).toBe(
    "Active"
  );
  tree.unmount();
});

test("the plan page opens from the sidebar row, account menu, and usage notice, and returns to chat", async () => {
  const tree = await render({
    billing: planBilling("low"),
    storage: null,
    conversationStorage: null
  });
  await settle();

  const row = tree.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Usage running low");
  expect(visibleText(row)).toContain("Upgrade");
  expect(tree.root.findAllByProps({ "data-testid": "m1-usage-notice" })).toHaveLength(1);

  await act(async () => {
    button(tree, "Upgrade")?.props.onClick({ currentTarget: null });
  });
  await settle();
  expect(tree.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(1);
  expect(tree.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Free");

  await act(async () => {
    button(tree, "Back to thread")?.props.onClick();
  });
  await settle();
  expect(tree.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(0);

  await act(async () => {
    button(tree, "Account and settings")?.props.onClick();
  });
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-account-menu-plan" }).props.onClick();
  });
  await settle(250);
  expect(tree.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(1);
  expect(tree.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  tree.unmount();
});

test("an active trial shows Pro trial, its allowance notice, and an Upgrade action only when a higher plan exists", async () => {
  const tree = await render({
    billing: offerBilling(
      chatTrialActive({
        usage: { state: "low", resetsAt: CHAT_TRIAL_END },
        components: [{ source: "trial", plan: "pro", state: "low", resetsAt: CHAT_TRIAL_END }]
      })
    ),
    storage: null,
    conversationStorage: null
  });
  await settle();

  const row = tree.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Pro trial");
  expect(visibleText(row)).toContain("Manage");
  expect(visibleText(row)).not.toContain("Free plan");

  const notice = tree.root.findByProps({ "data-testid": "m1-usage-notice" });
  expect(visibleText(notice)).toContain("Trial allowance running low");
  expect(visibleText(notice)).toContain("Ends January 8, 2027");
  expect(visibleText(notice)).not.toContain("Resets");
  expect(visibleText(notice)).toContain("Upgrade");
  await act(async () => {
    button(tree, "Account and settings")?.props.onClick();
  });
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-account-menu-plan" }))).toContain(
    "Pro trial"
  );
  tree.unmount();
});

test("a canceled trial keeps Pro trial until its exact end moment", async () => {
  const tree = await render({
    billing: offerBilling(chatTrialCanceled()),
    storage: null,
    conversationStorage: null
  });
  await settle();
  const row = tree.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Pro trial");
  expect(visibleText(row)).toContain(
    `Canceled — ends ${formatOfferMoment(CHAT_TRIAL_END, "en-US")}`
  );
  expect(visibleText(row)).not.toMatch(/Free plan|Upgrade/);
  expect(tree.root.findAllByProps({ "data-testid": "m1-usage-notice" })).toHaveLength(0);
  tree.unmount();
});

test("a canceled trial low allowance uses Ends, not Resets", async () => {
  const tree = await render({
    billing: offerBilling(
      chatTrialCanceled({
        usage: { state: "low", resetsAt: CHAT_TRIAL_END },
        components: [{ source: "trial", plan: "pro", state: "low", resetsAt: CHAT_TRIAL_END }]
      })
    ),
    storage: null,
    conversationStorage: null
  });
  await settle();
  const notice = tree.root.findByProps({ "data-testid": "m1-usage-notice" });
  expect(visibleText(notice)).toContain("Trial allowance running low");
  expect(visibleText(notice)).toContain("Ends January 8, 2027");
  expect(visibleText(notice)).not.toContain("Resets");
  tree.unmount();
});

test("a referral reward shows Pro with Referral days and never a Free plan upgrade", async () => {
  const tree = await render({
    billing: offerBilling(
      chatFreeReward({
        usage: { state: "low", resetsAt: null },
        components: [{ source: "reward", plan: "pro", state: "normal", resetsAt: CHAT_REWARD_END }]
      })
    ),
    storage: null,
    conversationStorage: null
  });
  await settle();
  const row = tree.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Pro");
  expect(visibleText(row)).toContain("Referral days");
  expect(visibleText(row)).not.toMatch(/Free plan|Upgrade/);
  expect(tree.root.findAllByProps({ "data-testid": "m1-usage-notice" })).toHaveLength(0);
  await act(async () => {
    button(tree, "Account and settings")?.props.onClick();
  });
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-account-menu-plan" }))).toContain(
    "Pro"
  );
  tree.unmount();
});

test("Max with a banked reward shows Max without a reward label", async () => {
  const tree = await render({
    billing: offerBilling(
      chatOverview({
        plan: "max",
        billedPlan: "max",
        entitlementSource: "paid",
        subscription: chatSubscription({ plan: "max", amountMinor: 9900, baseMinor: 9900 }),
        components: [{ source: "paid", plan: "max", state: "normal", resetsAt: CHAT_TRIAL_END }],
        referral: {
          enabled: true,
          canClaim: false,
          rewards: [{ id: "reward_banked", days: 30, originalDays: 30, status: "banked" }],
          rewardDays: { pro: 15, max: 30, ultra: 60 }
        }
      })
    ),
    storage: null,
    conversationStorage: null
  });
  await settle();
  const row = tree.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Max plan");
  expect(visibleText(row)).toContain("Manage");
  await act(async () => {
    button(tree, "Account and settings")?.props.onClick();
  });
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-account-menu-plan" }))).toContain(
    "Max"
  );
  tree.unmount();
});

test("an exhausted trial shows Pro trial ended and Continue with Pro", async () => {
  const tree = await render({
    billing: offerBilling(
      chatTrialActive({
        usage: { state: "exhausted", resetsAt: CHAT_TRIAL_END },
        components: [{ source: "trial", plan: "pro", state: "exhausted", resetsAt: CHAT_TRIAL_END }]
      })
    ),
    storage: null,
    conversationStorage: null
  });
  await settle();
  const row = tree.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Pro trial ended");
  expect(visibleText(row)).toContain("Continue with Pro");
  const notice = tree.root.findByProps({ "data-testid": "m1-usage-notice" });
  expect(visibleText(notice)).toContain("Trial allowance reached");
  const continuePro = button(tree, "Continue with Pro");
  expect(continuePro).toBeDefined();
  await act(async () => {
    continuePro?.props.onClick({ currentTarget: null });
  });
  await settle();
  expect(tree.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(1);
  tree.unmount();
});

test("a Pro allowance notice says See plans when no higher plan is published", async () => {
  const tree = await render({
    billing: offerBilling(
      chatOverview({
        plan: "pro",
        billedPlan: "pro",
        entitlementSource: "paid",
        plans: CHAT_PLANS.filter((plan) => plan.id === "free" || plan.id === "pro"),
        subscription: chatSubscription(),
        usage: { state: "low", resetsAt: CHAT_TRIAL_END },
        components: [{ source: "paid", plan: "pro", state: "low", resetsAt: CHAT_TRIAL_END }]
      })
    ),
    storage: null,
    conversationStorage: null
  });
  await settle();
  const notice = tree.root.findByProps({ "data-testid": "m1-usage-notice" });
  expect(visibleText(notice)).toContain("Pro allowance running low");
  expect(visibleText(notice)).toContain("See plans");
  expect(visibleText(notice)).not.toContain("Upgrade");
  await act(async () => {
    button(tree, "See plans")?.props.onClick({ currentTarget: null });
  });
  await settle();
  expect(tree.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(1);
  tree.unmount();
});

test("the model list shows only the server-appropriate Pro model hint and unlocks it for a reward", async () => {
  const eligible = await render({
    billing: offerBilling(
      chatOverview({
        entitlementSource: "free",
        trial: chatTrial({ status: "available" }),
        components: [{ source: "free", plan: "free", state: "normal", resetsAt: CHAT_TRIAL_END }]
      })
    ),
    connect: async () => catalogConnection,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    eligible.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.onClick();
  });
  await settle();
  const eligibleHint = eligible.root.findByProps({ "data-testid": "m1-model-hint" });
  expect(visibleText(eligibleHint)).toBe("Try Pro models free for 7 days");
  eligible.unmount();

  const ineligible = await render({
    billing: offerBilling(
      chatOverview({
        entitlementSource: "free",
        trial: chatTrial({ status: "ineligible", eligible: false }),
        components: [{ source: "free", plan: "free", state: "normal", resetsAt: CHAT_TRIAL_END }]
      })
    ),
    connect: async () => catalogConnection,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    ineligible.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.onClick();
  });
  await settle();
  expect(visibleText(ineligible.root.findByProps({ "data-testid": "m1-model-hint" }))).toBe(
    "Pro models come with Pro"
  );
  ineligible.unmount();

  const reward = await render({
    billing: offerBilling(chatFreeReward()),
    connect: async () => catalogConnection,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    reward.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.onClick();
  });
  await settle();
  expect(reward.root.findAllByProps({ "data-testid": "m1-model-hint" })).toHaveLength(0);
  expect(text(reward)).not.toContain("Pro models come with Pro");
  expect(text(reward)).not.toContain("Try Pro models free for 7 days");
  reward.unmount();
});

test("the unentitled gate offers the eligible Pro trial and optional referral field", async () => {
  const auth = signedInAuth({
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => {
      throw new AuthFailure("entitlement", 402);
    }
  });
  const root = await render({
    auth,
    billing: offerBilling(
      chatOverview({
        entitlementSource: "free",
        trial: chatTrial({ status: "available" }),
        components: [{ source: "free", plan: "free", state: "normal", resetsAt: CHAT_TRIAL_END }],
        referral: {
          enabled: true,
          canClaim: false,
          rewards: [],
          rewardDays: { pro: 15, max: 30, ultra: 60 }
        }
      })
    ),
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-auth-state-unentitled" })).toHaveLength(1);
  expect(text(root)).toContain("This needs a paid plan. Choose a plan to continue.");
  const seeTrial = button(root, "See Pro trial");
  expect(seeTrial).toBeDefined();
  expect(button(root, "Have a referral code?")).toBeDefined();
  await act(async () => {
    seeTrial?.props.onClick();
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(1);
  root.unmount();
});

test("trial channel kill switch hides the model hint and See Pro trial gate, while enabled or legacy keeps them", async () => {
  const unentitled = signedInAuth({
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => {
      throw new AuthFailure("entitlement", 402);
    }
  });
  const base = chatOverview({
    entitlementSource: "free",
    trial: chatTrial({ status: "available" }),
    components: [{ source: "free", plan: "free", state: "normal", resetsAt: CHAT_TRIAL_END }]
  });
  const disabled = await render({
    auth: unentitled,
    billing: offerBilling({
      ...base,
      capabilities: {
        trial: { web: false, desktop: true, phone: true },
        referralAcquisition: true
      }
    }),
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  expect(button(disabled, "See Pro trial")).toBeUndefined();
  disabled.unmount();

  const enabled = await render({
    auth: unentitled,
    billing: offerBilling({
      ...base,
      capabilities: {
        trial: { web: true, desktop: false, phone: false },
        referralAcquisition: true
      }
    }),
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  expect(button(enabled, "See Pro trial")).toBeDefined();
  enabled.unmount();

  const hintDisabled = await render({
    billing: offerBilling({
      ...base,
      capabilities: {
        trial: { web: false, desktop: true, phone: true },
        referralAcquisition: true
      }
    }),
    connect: async () => catalogConnection,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    hintDisabled.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.onClick();
  });
  await settle();
  expect(visibleText(hintDisabled.root.findByProps({ "data-testid": "m1-model-hint" }))).toBe(
    "Pro models come with Pro"
  );
  hintDisabled.unmount();
});

test("the unentitled gate applies or clears a referral code without leaking it into a later session", async () => {
  const unentitled = signedInAuth({
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => {
      throw new AuthFailure("entitlement", 402);
    }
  });
  const overview = chatOverview({
    entitlementSource: "free",
    trial: chatTrial({ status: "available" }),
    components: [{ source: "free", plan: "free", state: "normal", resetsAt: CHAT_TRIAL_END }],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    },
    referral: {
      enabled: true,
      canClaim: false,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  const billingFor = (result: "applied" | "not_applied") => {
    const claims: string[] = [];
    const billing: BillingPort = {
      ...offerBilling(overview),
      async claimReferral(code) {
        claims.push(code);
        return result === "applied"
          ? { kind: "applied" as const }
          : { kind: "not_applied" as const };
      }
    };
    return { billing, claims };
  };

  const applied = billingFor("applied");
  const root = await render({
    auth: unentitled,
    billing: applied.billing,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    button(root, "Have a referral code?")?.props.onClick();
  });
  await act(async () => {
    root.root
      .findAllByType("input")
      .find((node) => node.props.id === "m1-auth-referral-code")
      ?.props.onChange({ target: { value: "GATE_APPLY" } });
  });
  expect(pendingReferralCode.peek()).toBeNull();
  await act(async () => {
    button(root, "Apply code")?.props.onClick();
    await Promise.resolve();
  });
  await settle();
  expect(applied.claims).toEqual(["GATE_APPLY"]);
  expect(pendingReferralCode.peek()).toBeNull();
  expect(text(root)).toContain("Referral code applied.");
  root.unmount();

  const rejected = billingFor("not_applied");
  const rejectedRoot = await render({
    auth: unentitled,
    billing: rejected.billing,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    button(rejectedRoot, "Have a referral code?")?.props.onClick();
  });
  await act(async () => {
    rejectedRoot.root
      .findAllByType("input")
      .find((node) => node.props.id === "m1-auth-referral-code")
      ?.props.onChange({ target: { value: "GATE_REJECT" } });
  });
  await act(async () => {
    button(rejectedRoot, "Apply code")?.props.onClick();
    await Promise.resolve();
  });
  await settle();
  expect(rejected.claims).toEqual(["GATE_REJECT"]);
  expect(pendingReferralCode.peek()).toBeNull();
  expect(text(rejectedRoot)).toContain("We couldn't apply that code. You can still continue.");
  rejectedRoot.unmount();

  const stale = billingFor("not_applied");
  const staleRoot = await render({
    auth: unentitled,
    billing: stale.billing,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    button(staleRoot, "Have a referral code?")?.props.onClick();
  });
  await act(async () => {
    staleRoot.root
      .findAllByType("input")
      .find((node) => node.props.id === "m1-auth-referral-code")
      ?.props.onChange({ target: { value: "GATE_STALE" } });
  });
  expect(pendingReferralCode.peek()).toBeNull();
  staleRoot.unmount();
  expect(pendingReferralCode.peek()).toBeNull();

  const later = billingFor("applied");
  const signedIn = await render({
    billing: later.billing,
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await settle();
  expect(later.claims).toEqual([]);
  signedIn.unmount();
});

test("the unentitled gate hides referral entry on phones or when acquisition is disabled", async () => {
  const unentitled = signedInAuth({
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => {
      throw new AuthFailure("entitlement", 402);
    }
  });
  const base = chatOverview({
    entitlementSource: "free",
    trial: chatTrial({ status: "available" }),
    components: [{ source: "free", plan: "free", state: "normal", resetsAt: CHAT_TRIAL_END }],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: false
    },
    referral: {
      enabled: true,
      canClaim: false,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  const disabled = await render({
    auth: unentitled,
    billing: offerBilling(base),
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null
  });
  await settle();
  expect(button(disabled, "Have a referral code?")).toBeUndefined();
  disabled.unmount();

  for (const storePlatform of ["ios", "android"] as const) {
    const phone = await render({
      auth: unentitled,
      billing: offerBilling({
        ...base,
        capabilities: {
          trial: { web: false, desktop: false, phone: true },
          referralAcquisition: true
        }
      }),
      storePlatform,
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null
    });
    await settle();
    expect(button(phone, "Have a referral code?")).toBeUndefined();
    phone.unmount();
  }
});

test("the device-file action picks a document and opens the picker-granted URI", async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const uri = "content://com.android.providers.downloads.documents/document/42";
  let granted: string | null = null;
  const workspaceOpen = createNativeWorkspaceOpen(async (command, args) => {
    calls.push({ command, args });
    if (command === PICK_DOCUMENT_URI_COMMAND) {
      granted = uri;
      return uri;
    }
    if (command === OPEN_PICKED_URI_COMMAND) {
      if (granted === null || args.uri !== granted) throw new Error("agent-invalid-input");
      return null;
    }
    throw new Error(`unexpected command ${command}`);
  }, "mobile");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspaceOpen,
    now: () => NOW
  });
  await settle();

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-open-more" }).props.onClick();
  });
  const action = root.root.findByProps({ "data-testid": "m1-open-device-file" });
  expect(action.props["aria-label"]).toBe("Open a file from this device");
  await act(async () => {
    action.props.onClick();
  });
  await settle();

  expect(calls).toEqual([
    { command: PICK_DOCUMENT_URI_COMMAND, args: {} },
    { command: OPEN_PICKED_URI_COMMAND, args: { uri } }
  ]);
  expect(root.root.findAllByProps({ "data-testid": "m1-device-file-notice" })).toHaveLength(0);
  root.unmount();
});

test("the device-file action reports an open refusal and stays hidden without a picker", async () => {
  const refused: WorkspaceOpenPort = {
    open: async () => {
      throw new Error("agent-invalid-input");
    },
    reveal: async () => {},
    pickDocument: async () => "content://docs/refused"
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspaceOpen: refused,
    now: () => NOW
  });
  await settle();

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-open-more" }).props.onClick();
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-open-device-file" }).props.onClick();
  });
  await settle();
  expect(text(root)).toContain("That file could not be opened.");
  root.unmount();

  const desktop = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    history: agentHistory([agentRecord()]),
    workspaceOpen: createNativeWorkspaceOpen(async () => null, "desktop"),
    now: () => NOW
  });
  await settle();
  expect(desktop.root.findAllByProps({ "data-testid": "m1-open-device-file" })).toHaveLength(0);
  desktop.unmount();
});

test("a verified release report bypasses legacy digest pinning and shows release identity", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, "core.example", OTHER_DIGEST, PIN_TIME);
  const root = await render({
    connect: async () => releaseConnection(),
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(text(root)).not.toContain("This server's program changed.");
  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(
    (JSON.parse(storage.getItem(trustPinKey("core.example")) ?? "{}") as { digest?: string }).digest
  ).toBe(OTHER_DIGEST);
  root.unmount();
});

test("unrelated host pins keep their changed behavior beside a release report", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, "router.example.test", OTHER_DIGEST, PIN_TIME);
  const root = await render({
    connect: async () => releaseConnection(),
    streamChat: fixtureStream,
    storage,
    conversationStorage: null
  });

  expect(root.root.findAllByType("textarea")).toHaveLength(1);
  expect(JSON.parse(storage.getItem(trustPinKey("router.example.test")) ?? "{}")).toMatchObject({
    version: 1,
    host: "router.example.test",
    digest: OTHER_DIGEST
  });
  expect(storage.getItem(trustPinKey("core.example"))).toBeNull();
  root.unmount();
});

test("a release verification failure preserves the release error code and failure report", async () => {
  const error = new ReleaseTrustError("release downgrade detected", "release-downgrade");
  error.report = buildReleaseFailureReport("release-downgrade", {
    host: "core.example",
    nowMs: NOW.getTime()
  });
  const root = await render({
    connect: async () => {
      throw error;
    },
    storage: new MemoryStorage(),
    conversationStorage: null
  });

  const rendered = text(root);
  expect(rendered).toContain("The server didn't pass the check.");
  expect(rendered).toContain("release-downgrade");
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  root.unmount();
});

test("a send release failure keeps releaseError and release_error through trust state", async () => {
  const failureReport = buildReleaseFailureReport("release-conflict", {
    host: "core.example",
    nowMs: NOW.getTime()
  }).toJSON();
  const root = await render({
    connect: async () => releaseConnection(),
    streamChat: async () => {
      throw new ChatFailure(
        "attestation",
        "release conflict",
        undefined,
        undefined,
        "release-conflict",
        failureReport
      );
    },
    storage: new MemoryStorage(),
    conversationStorage: null
  });

  await submit(root, "hello");
  await settle();
  const rendered = text(root);
  expect(rendered).toContain("release-conflict");
  root.unmount();
});

test("a pending referral code is claimed once after sign-in and refreshes the overview", async () => {
  pendingReferralCode.store("FRIEND_1");
  const claims: string[] = [];
  let overviews = 0;
  const base = planBilling();
  const billing: BillingPort = {
    ...base,
    async getOverview() {
      overviews += 1;
      return base.getOverview();
    },
    async claimReferral(code) {
      claims.push(code);
      return { kind: "applied" };
    }
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    billing
  });
  await settle();
  await settle();
  await settle();
  expect(claims).toEqual(["FRIEND_1"]);
  expect(pendingReferralCode.peek()).toBeNull();
  expect(overviews).toBeGreaterThanOrEqual(2);
  await act(async () => root.unmount());
});

test("not_applied clears the pending code and shows the neutral note once", async () => {
  pendingReferralCode.store("FRIEND_2");
  let claims = 0;
  const billing: BillingPort = {
    ...planBilling(),
    async claimReferral() {
      claims += 1;
      return { kind: "not_applied" };
    }
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    billing
  });
  await settle();
  await settle();
  await settle();
  expect(claims).toBe(1);
  expect(pendingReferralCode.peek()).toBeNull();
  expect(text(root)).toContain("Code not applied.");
  expect(root.root.findAllByProps({ "data-testid": "m1-referral-notice" })).toHaveLength(1);
  await settle();
  expect(claims).toBe(1);
  await act(async () => root.unmount());
});

test("a network failure keeps the code for one manual retry only", async () => {
  pendingReferralCode.store("FRIEND_3");
  let claims = 0;
  const billing: BillingPort = {
    ...planBilling(),
    async claimReferral() {
      claims += 1;
      return claims === 1 ? { kind: "unavailable" } : { kind: "applied" };
    }
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    billing
  });
  await settle();
  await settle();
  await settle();
  expect(claims).toBe(1);
  expect(pendingReferralCode.peek()).toBe("FRIEND_3");
  await settle();
  await settle();
  expect(claims).toBe(1);
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-referral-retry" }).props.onClick();
  });
  await settle();
  await settle();
  await settle();
  expect(claims).toBe(2);
  expect(pendingReferralCode.peek()).toBeNull();
  expect(root.root.findAllByProps({ "data-testid": "m1-referral-notice" })).toHaveLength(0);
  await act(async () => root.unmount());
});

test("a URL referral code is captured and cleaned while signed out, kept in memory only", async () => {
  const replaced: unknown[][] = [];
  const storageWrites: string[] = [];
  const original = Reflect.get(globalThis, "window");
  Reflect.set(globalThis, "window", {
    location: {
      href: "http://localhost/?ref=SAVE_1&utm=x",
      search: "?ref=SAVE_1&utm=x",
      pathname: "/",
      hash: ""
    },
    history: {
      state: { from: "test" },
      replaceState: (...args: unknown[]) => replaced.push(args)
    },
    localStorage: {
      getItem: () => null,
      setItem: (key: string) => storageWrites.push(key),
      removeItem: () => {}
    },
    matchMedia: (query: string) => ({
      matches: query.startsWith("(max-width"),
      addEventListener: () => {},
      removeEventListener: () => {}
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    open: () => ({})
  });
  let claims = 0;
  try {
    const root = await render({
      auth: signedInAuth({ getSession: async () => null }),
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null,
      billing: {
        ...planBilling(),
        async claimReferral() {
          claims += 1;
          return { kind: "applied" };
        }
      }
    });
    await settle();
    expect(pendingReferralCode.peek()).toBe("SAVE_1");
    expect(replaced).toEqual([[{ from: "test" }, "", "/?utm=x"]]);
    expect(claims).toBe(0);
    expect(storageWrites).toEqual([]);
    await act(async () => root.unmount());
    expect(pendingReferralCode.peek()).toBe("SAVE_1");
  } finally {
    pendingReferralCode.clear();
    if (original === undefined) Reflect.deleteProperty(globalThis, "window");
    else Reflect.set(globalThis, "window", original);
  }
});

test("StrictMode mount captures a URL referral code once", async () => {
  const replaced: unknown[][] = [];
  const original = Reflect.get(globalThis, "window");
  Reflect.set(globalThis, "window", {
    location: {
      href: "http://localhost/?ref=STRICT_1",
      search: "?ref=STRICT_1",
      pathname: "/",
      hash: ""
    },
    history: {
      state: { from: "test" },
      replaceState: (...args: unknown[]) => replaced.push(args)
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    matchMedia: (query: string) => ({
      matches: query.startsWith("(max-width"),
      addEventListener: () => {},
      removeEventListener: () => {}
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    open: () => ({})
  });
  try {
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <StrictMode>
          <M1Chat
            auth={signedInAuth({ getSession: async () => null })}
            connect={async () => connection}
            streamChat={fixtureStream}
            storage={null}
            conversationStorage={null}
          />
        </StrictMode>
      );
    });
    await settle();
    expect(pendingReferralCode.peek()).toBe("STRICT_1");
    expect(replaced).toHaveLength(1);
    await act(async () => root.unmount());
  } finally {
    pendingReferralCode.clear();
    if (original === undefined) Reflect.deleteProperty(globalThis, "window");
    else Reflect.set(globalThis, "window", original);
  }
});

/* -------------------------------------------------------------------------- *
 * Model policy and usage-denial UX
 * -------------------------------------------------------------------------- */

const POLICY_CATALOG = {
  ...connection,
  client: {
    ...connection.client,
    fetch: async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "gpt-oss-120b",
                name: "GPT-OSS 120B",
                type: "chat",
                context_window: 131_072
              },
              {
                id: "deepseek-v4-1-flash",
                name: "DeepSeek V4.1 Flash",
                type: "chat",
                context_window: 1_048_576
              },
              {
                id: "kimi-k3-1-pro",
                name: "Kimi K3.1 Pro",
                type: "chat",
                context_window: 131_072
              },
              {
                id: "llama3-3-70b",
                name: "Llama 3.3 70B",
                type: "chat",
                context_window: 131_072
              },
              {
                id: "gpt-oss-safeguard-120b",
                name: "GPT-OSS Safeguard 120B",
                type: "chat",
                context_window: 131_072
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    }
  }
} as unknown as M1Connection;

test("the model list hides off-policy models and locks tiers above the plan", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };
  const root = await render({
    billing: modelPolicyBilling("free"),
    connect: async () => POLICY_CATALOG,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.onClick();
  });
  await settle();
  const rows = root.root.findAllByProps({ "data-testid": "m1-model-option" });
  const rowText = rows.map((row) => visibleText(row));
  expect(rowText.join(" | ")).toContain("GPT-OSS 120B");
  expect(rowText.join(" | ")).toContain("DeepSeek V4.1 Flash");
  expect(rowText.join(" | ")).not.toContain("Llama 3.3 70B");
  expect(rowText.join(" | ")).not.toContain("GPT-OSS Safeguard 120B");
  expect(rows.map((row) => row.props["aria-disabled"])).toEqual([false, true, true]);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-model-hint" }))).toBe(
    "Pro models come with Pro"
  );
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-model-max-hint" }))).toBe(
    "Max models come with Max"
  );

  await act(async () => {
    rows[1]!.props.onClick();
    rows[2]!.props.onKeyDown({
      key: "Enter",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  await settle();
  expect(
    root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props["aria-label"]
  ).toContain("GPT-OSS 120B");
  await submit(root, "hello");
  await settle();
  expect(sent).toEqual(["gpt-oss-120b"]);
  root.unmount();
});

test("a downgrade falls back to the first allowed model, sends it, and says so", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };
  const props: Parameters<typeof M1Chat>[0] = {
    billing: modelPolicyBilling("max"),
    connect: async () => POLICY_CATALOG,
    streamChat,
    storage: null,
    conversationStorage: null
  };
  await withModelPreference("deepseek-v4-1-flash", async () => {
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(<M1Chat auth={signedInAuth()} {...props} />);
    });
    await settle();
    expect(
      root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props["aria-label"]
    ).toContain("DeepSeek V4.1 Flash");

    await act(async () => {
      root.update(<M1Chat auth={signedInAuth()} {...props} billing={modelPolicyBilling("free")} />);
    });
    await settle();
    await settle();
    expect(
      root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props["aria-label"]
    ).toContain("GPT-OSS 120B");
    expect(
      visibleText(root.root.findByProps({ "data-testid": "m1-model-policy-notice" }))
    ).toContain("isn't available on this plan");
    await submit(root, "hello");
    await settle();
    expect(sent).toEqual(["gpt-oss-120b"]);
    root.unmount();
  });
});

test("while billing overview is unavailable only the free baseline is offered", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };
  const root = await render({
    connect: async () => POLICY_CATALOG,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-model-policy-notice" }))).toContain(
    "Only GPT-OSS 120B is available"
  );
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.onClick();
  });
  await settle();
  const rows = root.root.findAllByProps({ "data-testid": "m1-model-option" });
  expect(rows).toHaveLength(1);
  expect(visibleText(rows[0]!)).toContain("GPT-OSS 120B Handles long documents");
  expect(visibleText(root.root)).not.toContain("DeepSeek");
  await submit(root, "hello");
  await settle();
  expect(sent).toEqual(["gpt-oss-120b"]);
  root.unmount();
});

test("a valid empty model policy fails closed with a configuration error", async () => {
  const sent: string[] = [];
  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    sent.push(model);
    options?.onRequestStarted?.();
    options?.onDelta?.("ok");
    return { text: "ok", model };
  };
  const root = await render({
    billing: offerBilling(chatOverview({ modelPolicy: [] })),
    connect: async () => POLICY_CATALOG,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();
  const error = root.root.findByProps({ "data-testid": "m1-model-policy-error" });
  expect(visibleText(error)).toContain("No model is available");
  expect(root.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  await submit(root, "hello");
  await settle();
  expect(sent).toEqual([]);
  root.unmount();
});

test("a usage denial keeps the session, refreshes billing, and opens plans", async () => {
  let reads = 0;
  const base = modelPolicyBilling("pro");
  const billing: BillingPort = {
    async getOverview() {
      reads += 1;
      return base.getOverview();
    },
    async checkout() {
      return { kind: "unknown" as const };
    }
  };
  const streamChat: typeof streamM1Chat = async () => {
    throw new ChatFailure(
      "usage",
      "usage is not allowed",
      402,
      undefined,
      undefined,
      undefined,
      "usage_denied"
    );
  };
  const root = await render({
    billing,
    connect: async () => POLICY_CATALOG,
    streamChat,
    storage: null,
    conversationStorage: null
  });
  await settle();
  const readsBefore = reads;
  await submit(root, "hello");
  await settle();
  const banner = root.root.findByProps({ "data-testid": "m1-usage-denied-notice" });
  expect(visibleText(banner)).toContain("Usage is not allowed");
  expect(reads).toBeGreaterThan(readsBefore);
  expect(text(root)).not.toContain("This needs a paid plan");
  await act(async () => {
    button(root, "See plans")?.props.onClick({ currentTarget: null });
  });
  await settle();
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-page" })).toHaveLength(1);
  root.unmount();
});

test("voice mode and read-aloud are locked on a free plan and unlock on Pro", async () => {
  const props: Parameters<typeof M1Chat>[0] = {
    billing: modelPolicyBilling("free"),
    connect: async () => connection,
    streamChat: fixtureStream,
    voiceChat: true,
    voiceDevices: {
      listen: async () => {
        throw new Error("microphone must not open while voice is locked");
      }
    } as unknown as Parameters<typeof M1Chat>[0]["voiceDevices"],
    storage: null,
    conversationStorage: null
  };

  await withModelPreference("gpt-oss-120b", async () => {
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(<M1Chat auth={signedInAuth()} {...props} />);
    });
    await settle();

    const voice = root.root.findByProps({ "data-testid": "m1-voice-mode-toggle" });
    expect(voice.props.disabled).toBe(true);
    expect(voice.props["data-locked"]).toBe("true");
    expect(voice.props.title).toBe("Voice comes with Pro");

    await submit(root, "hello");
    await settle();
    const readAloud = root.root
      .findAll((node) => node.type === "button" && node.props["data-testid"] === "m1-read-aloud")
      .at(-1)!;
    expect(readAloud.props.disabled).toBe(true);
    expect(readAloud.props["aria-disabled"]).toBe(true);
    expect(readAloud.props.title).toBe("Voice comes with Pro");

    await act(async () => {
      root.update(<M1Chat auth={signedInAuth()} {...props} billing={modelPolicyBilling("pro")} />);
    });
    await settle();
    const unlockedVoice = root.root.findByProps({ "data-testid": "m1-voice-mode-toggle" });
    expect(unlockedVoice.props.disabled).toBe(false);
    const unlockedReadAloud = root.root
      .findAll((node) => node.type === "button" && node.props["data-testid"] === "m1-read-aloud")
      .at(-1)!;
    expect(unlockedReadAloud.props.disabled).toBe(false);
    expect(unlockedReadAloud.props.title).not.toBe("Voice comes with Pro");
    root.unmount();
  });
});

test("changeModel rejects locked, off-policy, and unknown models without persisting", async () => {
  await withModelPreference("gpt-oss-120b", async (values) => {
    const root = await render({
      billing: modelPolicyBilling("free"),
      connect: async () => POLICY_CATALOG,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: null
    });
    await settle();

    const onSelectModel = root.root.findByType(M1Composer).props.onSelectModel as (
      modelId: string
    ) => Promise<void>;
    for (const blocked of ["deepseek-v4-1-flash", "llama3-3-70b", "not-a-model"]) {
      await expect(onSelectModel(blocked)).rejects.toThrow("model is not available on this plan");
    }
    expect(JSON.parse(values.get(M1_MODEL_STORAGE_KEY) ?? "null")).toEqual({
      version: M1_MODEL_STORAGE_VERSION,
      modelId: "gpt-oss-120b"
    });
    expect(
      root.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props["aria-label"]
    ).toContain("GPT-OSS 120B");
    root.unmount();
  });
});

test("voice mode and read-aloud stay locked while billing overview is unavailable", async () => {
  const root = await render({
    connect: async () => POLICY_CATALOG,
    streamChat: fixtureStream,
    voiceChat: true,
    storage: null,
    conversationStorage: null
  });
  await settle();

  const voice = root.root.findByProps({ "data-testid": "m1-voice-mode-toggle" });
  expect(voice.props.disabled).toBe(true);
  expect(voice.props["data-locked"]).toBe("true");
  expect(voice.props.title).toBe("Voice comes with Pro");

  await submit(root, "hello");
  await settle();
  const readAloud = root.root
    .findAll((node) => node.type === "button" && node.props["data-testid"] === "m1-read-aloud")
    .at(-1)!;
  expect(readAloud.props.disabled).toBe(true);
  expect(readAloud.props["aria-disabled"]).toBe(true);
  expect(readAloud.props.title).toBe("Voice comes with Pro");
  root.unmount();
});
