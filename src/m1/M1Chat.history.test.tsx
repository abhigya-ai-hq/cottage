import { beforeEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { VerificationReport } from "./coreProxy";
import type { AuthPort } from "@/ports/auth";
import { clearToken } from "./token";
import { M1Chat, type M1ChatHistory } from "./M1Chat";
import { ChatFailure, streamM1Chat, type M1Connection } from "./inference";
import type { ConversationRecord, ConversationStorage, ProjectRecord } from "./conversationStore";
import {
  createMessage,
  newConversation,
  type ContextMessage,
  type Conversation,
  type Message
} from "./session";
import { branchPath } from "./chat/branches";
import { M1AssistantMessage } from "./chat/M1Turn";
import { photoDraftFromResult } from "./photos";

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

/** The verified connection, answering the model catalog the picker reads. */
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
                context_window: 131_072
              },
              {
                id: "deepseek-v4-1-flash",
                name: "DeepSeek V4.1 Flash",
                type: "chat",
                context_window: 1_048_576
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    }
  }
} as unknown as M1Connection;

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
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    }
  }
} as unknown as M1Connection;

const fixtureStream: typeof streamM1Chat = async (_client, _context, model, options) => {
  options?.onRequestStarted?.();
  options?.onDelta?.("synced reply");
  return { text: "synced reply", model };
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

beforeEach(() => {
  clearToken();
});

function record(id: string, title: string): ConversationRecord {
  const base = newConversation("gpt-oss-120b", title);
  const conversation: Conversation = { ...base, id };
  const message: Message = {
    ...createMessage(conversation, [], {
      role: "user",
      text: `${title} text`,
      deviceId: "device"
    }),
    conversationId: id
  };
  return { ...conversation, messages: [message] };
}

function fakeHistory(
  records: ConversationRecord[],
  syncStatus: M1ChatHistory["syncStatus"] = null,
  projects: ProjectRecord[] = []
): M1ChatHistory & {
  records: ConversationRecord[];
  appendMessage: (conversation: Conversation, message: Message) => Promise<void>;
} {
  const history = {
    userId: "user-1",
    records,
    projects,
    status: "ready" as const,
    error: null,
    notices: [],
    syncStatus,
    async appendMessage() {},
    async branchConversation() {},
    async removeMessage() {},
    async deleteConversation() {},
    async createProject() {
      return "project-new";
    },
    async renameProject() {},
    async deleteProject() {},
    async clearAll() {}
  };
  return history;
}

function isStreamWord(instance: import("react-test-renderer").ReactTestInstance): boolean {
  return (
    typeof instance.props.className === "string" &&
    instance.props.className.includes("m1-stream-word")
  );
}

function visibleText(instance: import("react-test-renderer").ReactTestInstance): string {
  const pieces = instance.children.map((child) =>
    typeof child === "string" ? child : visibleText(child)
  );
  // Word-fade spans wrap the same text nodes without adding word gaps.
  if (instance.children.some((child) => typeof child !== "string" && isStreamWord(child))) {
    return pieces.join("");
  }
  return pieces.join(" ");
}

function rows(tree: ReactTestRenderer): import("react-test-renderer").ReactTestInstance[] {
  return tree.root.findAllByProps({ "data-testid": "m1-sidebar-row" });
}

function activeRowTitle(tree: ReactTestRenderer): string {
  const active = rows(tree).find((node) => node.props["aria-current"] === "true");
  return active ? visibleText(active).trim() : "";
}

function pickerLabel(tree: ReactTestRenderer): string {
  const trigger = tree.root.findByProps({ "data-testid": "m1-project-picker-trigger" });
  return (
    visibleText(trigger).replace(/\s+/g, " ").trim() || String(trigger.props["aria-label"] ?? "")
  );
}

async function chooseThisComputer(tree: ReactTestRenderer): Promise<void> {
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-project-picker-trigger" }).props.onClick();
  });
  const row = tree.root
    .findAllByProps({ role: "menuitemradio" })
    .find((node) => visibleText(node).trim().startsWith("No project"));
  if (row === undefined) throw new Error("No No project row");
  await act(async () => {
    row.props.onClick();
  });
}

function rowButton(
  tree: ReactTestRenderer,
  title: string
): import("react-test-renderer").ReactTestInstance | undefined {
  return tree.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === `Open thread ${title}`);
}

async function signOut(tree: ReactTestRenderer): Promise<void> {
  const openAccount = tree.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Account and settings");
  await act(async () => {
    openAccount?.props.onClick();
  });
  // The account menu owns sign-out and confirms first; Settings has no
  // account tab.
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-account-menu-signout" }).props.onClick();
  });
  const confirm = tree.root.findByProps({
    "data-testid": "m1-account-signout-confirm-button"
  });
  await act(async () => {
    confirm.props.onClick();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

async function render(
  history: M1ChatHistory,
  props: Partial<Parameters<typeof M1Chat>[0]> = {}
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={fixtureStream}
        storage={null}
        history={history}
        {...props}
      />
    );
  });
  await act(async () => {
    await Promise.resolve();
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

test("remote records do not reset the active conversation when history updates", async () => {
  const a = record("conversation-a", "Alpha");
  const b = record("conversation-b", "Beta");
  const history = fakeHistory([a, b]);
  const root = await render(history);

  expect(activeRowTitle(root)).toBe("Alpha");

  await act(async () => {
    rowButton(root, "Beta")?.props.onClick();
  });
  expect(activeRowTitle(root)).toBe("Beta");

  // A new history object with a fresh array simulates a remote row update.
  const remote = record("conversation-c", "Gamma");
  await act(async () => {
    root.update(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={fixtureStream}
        storage={null}
        history={fakeHistory([remote, { ...a }, { ...b }])}
      />
    );
    await Promise.resolve();
  });

  expect(activeRowTitle(root)).toBe("Beta");
  expect(activeRowTitle(root)).not.toBe("Alpha");
  root.unmount();
});

test("sync state is a quiet dot, not visible copy", async () => {
  const disconnected = await render(
    fakeHistory([record("conversation-a", "Alpha")], { type: "Disconnected" })
  );
  const disconnectedStatus = disconnected.root.findByProps({
    "data-testid": "m1-account-status"
  });
  expect(disconnectedStatus.props["aria-label"]).toBe("Saving to your account");
  expect(disconnectedStatus.props.className).toContain("sr-only");
  expect(visibleText(disconnected.root)).not.toContain("Synced");
  expect(visibleText(disconnected.root)).not.toContain("Saved threads");
  disconnected.unmount();

  const synced = await render(fakeHistory([record("conversation-a", "Alpha")], { type: "Synced" }));
  const syncedStatus = synced.root.findByProps({ "data-testid": "m1-account-status" });
  expect(syncedStatus.props["aria-label"]).toBe("Saved to your account");
  expect(syncedStatus.props.className).toContain("sr-only");
  expect(visibleText(synced.root)).not.toContain("Synced");
  synced.unmount();
});

test("the owner gate does not read or write the legacy transcript store", async () => {
  const calls = { get: 0, set: 0, remove: 0 };
  const storage: ConversationStorage = {
    getItem() {
      calls.get += 1;
      return null;
    },
    setItem() {
      calls.set += 1;
    },
    removeItem() {
      calls.remove += 1;
    }
  };

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={fixtureStream}
        storage={null}
        conversationStorage={storage}
        ownerGate={<div data-testid="owner-gate">owner setup pending</div>}
      />
    );
  });
  await act(async () => {
    await Promise.resolve();
  });

  expect(JSON.stringify(root.toJSON())).toContain("owner setup pending");
  expect(root.root.findAllByType("form")).toHaveLength(0);
  expect(calls).toEqual({ get: 0, set: 0, remove: 0 });
  root.unmount();
});

test("sign-out reports null and removes the previous account's synced history", async () => {
  let current: string | null = "user-1";
  const auth: AuthPort = {
    getSession: async () => (current === null ? null : { userId: current, entitled: true }),
    mintToken: async () => {
      if (current === null) throw new Error("signed out");
      return entitlementToken(true, current);
    },
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {
      current = null;
    }
  };
  const changes: Array<string | null> = [];
  const history = fakeHistory([record("conversation-a", "Alpha")]);

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={auth}
        connect={async () => connection}
        streamChat={fixtureStream}
        storage={null}
        history={history}
        onAuthChange={(userId) => changes.push(userId)}
      />
    );
  });
  await act(async () => {
    await Promise.resolve();
  });

  expect(JSON.stringify(root.toJSON())).toContain("Alpha text");
  expect(changes.at(-1)).toBe("user-1");

  await signOut(root);

  expect(changes.at(-1)).toBeNull();
  expect(JSON.stringify(root.toJSON())).not.toContain("Alpha text");
  expect(JSON.stringify(root.toJSON())).toContain("Sign in");
  root.unmount();
});

test("the synced history path forwards the cache secret to streamChat", async () => {
  const captured: Array<NonNullable<Parameters<typeof streamM1Chat>[3]>> = [];
  const root = await render(fakeHistory([]), {
    cacheSecret: { userId: "user-1", secret: "ef".repeat(32) },
    streamChat: async (_client, _context, model, options) => {
      captured.push(options ?? {});
      return { text: "synced reply", model };
    }
  });

  await submit(root, "carry the namespace");
  expect(captured).toHaveLength(1);
  expect(captured[0]?.cacheSecret).toBe("ef".repeat(32));
  root.unmount();
});

test("the synced history path omits the cache secret when none is supplied", async () => {
  const captured: Array<NonNullable<Parameters<typeof streamM1Chat>[3]>> = [];
  const root = await render(fakeHistory([]), {
    streamChat: async (_client, _context, model, options) => {
      captured.push(options ?? {});
      return { text: "synced reply", model };
    }
  });

  await submit(root, "no namespace");
  expect(captured).toHaveLength(1);
  expect(captured[0] !== undefined && "cacheSecret" in captured[0]).toBe(false);
  root.unmount();
});

test("a refused history append blocks the send and shows a persistence error", async () => {
  const history = fakeHistory([]);
  history.appendMessage = async () => {
    throw new Error("refused");
  };

  let streamed = false;
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={async (_client, context, model, options) => {
          streamed = true;
          return fixtureStream(_client, context, model, options);
        }}
        storage={null}
        history={history}
      />
    );
  });
  await act(async () => {
    await Promise.resolve();
  });

  const textarea = root.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: "must fail closed" } });
  });
  const form = root.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });

  expect(streamed).toBe(false);
  expect(JSON.stringify(root.toJSON())).toContain("couldn't be saved");
  root.unmount();
});

test("the synced clear-all confirmation names the cross-device effect", async () => {
  let cleared = 0;
  const history = {
    ...fakeHistory([record("synced-clear", "Synced clear")]),
    notices: ["Storage notice"],
    clearAll: async () => {
      cleared += 1;
    }
  };
  const root = await render(history);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const openAccount = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Account and settings");
  await act(async () => {
    openAccount?.props.onClick();
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-account-menu-settings" }).props.onClick();
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-settings-tab-data" }).props.onClick();
  });

  // Settings → Data states what the action does before it can be pressed.
  const trigger = root.root.findByProps({ "data-testid": "m1-clear-all-trigger" });
  expect(visibleText(trigger)).toBe("Clear all threads");
  expect(visibleText(root.root)).toContain(
    "Removes every thread from every device you're signed in on. An encrypted copy stays on our servers."
  );

  await act(async () => {
    trigger.props.onClick();
  });
  expect(cleared).toBe(0);

  const copy = visibleText(root.root).replace(/\s+/g, " ");
  expect(copy).toContain("Clear all threads?");
  expect(copy).toContain("every device you're signed in on");
  expect(copy).toContain("An encrypted copy stays on our servers");
  expect(copy).toContain("restore them from a device that still has these threads");
  expect(copy).not.toContain("cannot be undone");

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-clear-all-confirm-button" }).props.onClick();
    await Promise.resolve();
  });
  expect(cleared).toBe(1);

  root.unmount();
});

test("stopping keeps the partial reply through the history repository", async () => {
  let emit!: (text: string) => void;
  const history = fakeHistory([]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  const streamChat: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      emit = (delta) => options?.onDelta?.(delta);
      options?.signal?.addEventListener(
        "abort",
        () => reject(new ChatFailure("aborted", "stopped")),
        { once: true }
      );
    });

  const root = await render(history, { streamChat });
  await submit(root, "history partial");
  await act(async () => {
    emit("Half a thou");
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  await act(async () => {
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Stop generating")
      ?.props.onClick();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // The partial text went through the same append path as a complete reply.
  expect(appended.map((message) => `${message.role}:${message.text}`)).toEqual([
    "user:history partial",
    "assistant:Half a thou"
  ]);
  root.unmount();
});

test("a refused partial reply is reported instead of claimed as saved", async () => {
  let emit!: (text: string) => void;
  let calls = 0;
  const history = fakeHistory([]);
  history.appendMessage = async () => {
    calls += 1;
    if (calls > 1) throw new Error("refused");
  };
  const streamChat: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      emit = (delta) => options?.onDelta?.(delta);
      options?.signal?.addEventListener(
        "abort",
        () => reject(new ChatFailure("aborted", "stopped")),
        { once: true }
      );
    });

  const root = await render(history, { streamChat });
  await submit(root, "refused partial");
  await act(async () => {
    emit("Half a thou");
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  await act(async () => {
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Stop generating")
      ?.props.onClick();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(JSON.stringify(root.toJSON())).toContain("couldn't be saved");
  root.unmount();
});

test("the rail reaches live projects when the account has no chats", async () => {
  const pilot: ProjectRecord = {
    id: "pilot",
    name: "Pilot",
    createdAt: "2026-11-20T10:00:00.000Z",
    instructions: null
  };
  const created: string[] = [];
  const renamed: Array<[string, string]> = [];
  const deleted: string[] = [];
  const history: M1ChatHistory = {
    ...fakeHistory([]),
    projects: [pilot],
    createProject: async (name) => {
      created.push(name);
      return "project-renewal";
    },
    renameProject: async (id, name) => {
      renamed.push([id, name]);
    },
    deleteProject: async (id) => {
      deleted.push(id);
    }
  };
  const root = await render(history);

  // Zero records: the section comes from the shell's project list, not from a
  // record that could name the repository.
  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-label"]).toBe("Pilot, 0 threads");
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-empty" })).toHaveLength(1);

  // Create goes through the shell's writer.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-project-name" })
      .props.onChange({ target: { value: "Renewal" } });
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-project-name" })
      .props.onKeyDown({ key: "Enter", preventDefault() {}, stopPropagation() {} });
    await Promise.resolve();
  });
  expect(created).toEqual(["Renewal"]);

  // Rename and delete go through the same contract.
  await act(async () => {
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Project actions for Pilot")
      ?.props.onClick();
  });
  await act(async () => {
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Rename project Pilot")
      ?.props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-project-name" })
      .props.onChange({ target: { value: "Pilot renewal" } });
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-project-name" })
      .props.onKeyDown({ key: "Enter", preventDefault() {}, stopPropagation() {} });
    await Promise.resolve();
  });
  expect(renamed).toEqual([["pilot", "Pilot renewal"]]);

  await act(async () => {
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Project actions for Pilot")
      ?.props.onClick();
  });
  await act(async () => {
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Delete project Pilot")
      ?.props.onClick();
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-sidebar-project-delete-confirm" }).props.onClick();
    await Promise.resolve();
  });
  expect(deleted).toEqual(["pilot"]);

  root.unmount();
});

test("a conversation started from a project's new-chat action is born in that project", async () => {
  const pilot: ProjectRecord = {
    id: "pilot",
    name: "Pilot",
    createdAt: "2026-11-20T10:00:00.000Z",
    instructions: null
  };
  const appends: Array<{ role: string; projectId?: string | null }> = [];
  const history: M1ChatHistory = {
    ...fakeHistory([]),
    projects: [pilot],
    appendMessage: async (_conversation, message, options) => {
      appends.push({ role: message.role, projectId: options?.projectId ?? null });
    }
  };
  const root = await render(history);

  // The project offers its own new-chat action.
  await act(async () => {
    root.root.findByProps({ "data-project-new-chat": "pilot" }).props.onClick();
  });

  // The composer says where the conversation will land.
  expect(pickerLabel(root)).toContain("Pilot");

  // The first turn carries the project; it is the conversation's birth write.
  await submit(root, "Hello from the project");
  expect(appends.filter((append) => append.role === "user")).toEqual([
    { role: "user", projectId: "pilot" }
  ]);

  root.unmount();
});

test("removing the draft's project sends the next conversation ungrouped", async () => {
  const pilot: ProjectRecord = {
    id: "pilot",
    name: "Pilot",
    createdAt: "2026-11-20T10:00:00.000Z",
    instructions: null
  };
  const appends: Array<{ role: string; projectId?: string | null }> = [];
  const history: M1ChatHistory = {
    ...fakeHistory([]),
    projects: [pilot],
    appendMessage: async (_conversation, message, options) => {
      appends.push({ role: message.role, projectId: options?.projectId ?? null });
    }
  };
  const root = await render(history);

  await act(async () => {
    root.root.findByProps({ "data-project-new-chat": "pilot" }).props.onClick();
  });
  expect(pickerLabel(root)).toContain("Pilot");

  // No project drops the association without starting another chat.
  await chooseThisComputer(root);
  expect(pickerLabel(root)).toContain("No project");

  await submit(root, "Hello without a project");
  expect(appends.filter((append) => append.role === "user")).toEqual([
    { role: "user", projectId: null }
  ]);

  root.unmount();
});

test("the global new chat stays ungrouped even after a project chat was started", async () => {
  const pilot: ProjectRecord = {
    id: "pilot",
    name: "Pilot",
    createdAt: "2026-11-20T10:00:00.000Z",
    instructions: null
  };
  const appends: Array<{ role: string; projectId?: string | null }> = [];
  const history: M1ChatHistory = {
    ...fakeHistory([]),
    projects: [pilot],
    appendMessage: async (_conversation, message, options) => {
      appends.push({ role: message.role, projectId: options?.projectId ?? null });
    }
  };
  const root = await render(history);

  await act(async () => {
    root.root.findByProps({ "data-project-new-chat": "pilot" }).props.onClick();
  });
  // The rail's global New chat clears the draft's project.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-new-chat" }).props.onClick();
  });
  expect(pickerLabel(root)).toContain("No project");

  await submit(root, "Hello from the global button");
  expect(appends.filter((append) => append.role === "user")).toEqual([
    { role: "user", projectId: null }
  ]);

  root.unmount();
});

test("a queued send that cannot be stored keeps its text and the rest of the queue", async () => {
  const history = fakeHistory([]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
    if (message.text === "Second question") throw new Error("storage unavailable");
  };

  let finish!: () => void;
  const streamChat: typeof streamM1Chat = (_client, _context, model) =>
    new Promise((resolve) => {
      finish = () => resolve({ text: "First reply", model });
    });

  const root = await render(history, { streamChat });
  await submit(root, "First question");
  await submit(root, "Second question");
  await submit(root, "Third question");

  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // The failure is reported where the queue is, the refused text is still
  // queued, and the item behind it did not vanish.
  const error = root.root.findByProps({ "data-testid": "m1-queue-error" });
  expect(visibleText(error)).toContain("still queued");
  expect(
    root.root
      .findAllByProps({ "data-testid": "m1-queue-item" })
      .map((node) => visibleText(node).replace(/\s+/g, " ").trim())
  ).toEqual(["1 Second question", "2 Third question"]);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-queue-caption" }))).toContain(
    "paused"
  );
  // Only the first turn and its reply reached the store.
  expect(appended.map((message) => `${message.role}:${message.text}`)).toEqual([
    "user:First question",
    "assistant:First reply",
    "user:Second question"
  ]);
  root.unmount();
});

/**
 * A conversation whose first prompt was edited once. The edit is a sibling of
 * the stored turn (`branchAt` says when it forked), and each side keeps the
 * answer it produced.
 */
function branchedRecord(): ConversationRecord {
  const conversation: Conversation = {
    ...newConversation("gpt-oss-120b", "Invoice subject"),
    id: "conversation-branched"
  };
  const at = (minute: number): string => `2026-11-27T09:${String(minute).padStart(2, "0")}:00.000Z`;
  const base = {
    conversationId: conversation.id,
    deviceId: "device",
    status: "complete" as const
  };

  return {
    ...conversation,
    messages: [
      {
        ...base,
        id: "turn-1",
        role: "user" as const,
        text: "subject line for the invoice email",
        createdAt: at(0)
      },
      {
        ...base,
        id: "reply-1",
        role: "assistant" as const,
        text: "Invoice for November — due 15 December",
        createdAt: at(1),
        parentId: "turn-1"
      },
      {
        ...base,
        id: "turn-2",
        role: "user" as const,
        text: "subject line for the chase email",
        createdAt: at(5),
        branchAt: at(5)
      },
      {
        ...base,
        id: "reply-2",
        role: "assistant" as const,
        text: "Chasing invoice INV-2481",
        createdAt: at(6),
        parentId: "turn-2"
      }
    ]
  };
}

test("a branched conversation shows one path at a time, newest branch first", async () => {
  const root = await render(fakeHistory([branchedRecord()]));

  // Exactly one branch is drawn: the edited prompt and its own answer. The
  // turn it replaced and the answer that belonged to it are not in the
  // transcript at all, so nothing from two directions appears at once.
  const shown = visibleText(root.root);
  expect(shown).toContain("subject line for the chase email");
  expect(shown).toContain("Chasing invoice INV-2481");
  expect(shown).not.toContain("subject line for the invoice email");
  expect(shown).not.toContain("Invoice for November");

  const nav = root.root.findByProps({ "data-testid": "m1-branch-nav" });
  expect(nav.props["aria-label"]).toBe("2 versions of this prompt");
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-branch-count" }))
      .replace(/\s+/g, " ")
      .trim()
  ).toBe("2 of 2");

  // Switching shows the older branch and *its* continuation, not both.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-branch-previous" }).props.onClick();
    await Promise.resolve();
  });

  const switched = visibleText(root.root);
  expect(switched).toContain("subject line for the invoice email");
  expect(switched).toContain("Invoice for November");
  expect(switched).not.toContain("subject line for the chase email");
  expect(switched).not.toContain("Chasing invoice INV-2481");
  root.unmount();
});

test("editing a user turn forks and keeps the original and its answer", async () => {
  const conversation = branchedRecord();
  const history = fakeHistory([conversation]);
  const appended: Message[] = [];
  const removed: string[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const root = await render(history);

  // Edit the stored turn rather than the fork, so the fork is what is added.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-branch-previous" }).props.onClick();
    await Promise.resolve();
  });
  // One edit control: the one user turn on the active branch.
  expect(
    root.root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "m1-edit-message"
    )
  ).toHaveLength(1);
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onChange({ target: { value: "subject line for the receipt email" } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });

  // Nothing is deleted: the stored turn and everything after it stay.
  expect(removed).toEqual([]);
  const [fork, reply] = appended;
  expect(fork?.role).toBe("user");
  expect(fork?.text).toBe("subject line for the receipt email");
  // The fork is a sibling of the turn it replaces: same parent (none here), and
  // a fork time that orders it after — its own timestamp, not the wall clock.
  expect(fork?.parentId).toBeUndefined();
  expect(fork?.branchAt).toBe(fork?.createdAt);
  // The fork is answered as a new prompt, and the answer hangs off the fork.
  expect(reply?.role).toBe("assistant");
  expect(reply?.parentId).toBe(fork?.id);
  root.unmount();
});

/**
 * Three complete exchanges, each turn attached to the one before it. Editing
 * the middle prompt has to keep the first exchange above it and the third
 * exchange below it on the branch the reader came from.
 */
function sixTurnRecord(): ConversationRecord {
  const conversation: Conversation = {
    ...newConversation("gpt-oss-120b", "Six turns"),
    id: "conversation-six"
  };
  const at = (minute: number): string => `2026-11-27T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const base = {
    conversationId: conversation.id,
    deviceId: "device",
    status: "complete" as const
  };

  return {
    ...conversation,
    messages: [
      { ...base, id: "turn-1", role: "user" as const, text: "First question", createdAt: at(0) },
      {
        ...base,
        id: "reply-1",
        role: "assistant" as const,
        text: "First reply",
        createdAt: at(1),
        parentId: "turn-1"
      },
      {
        ...base,
        id: "turn-2",
        role: "user" as const,
        text: "Second question",
        createdAt: at(2),
        parentId: "reply-1"
      },
      {
        ...base,
        id: "reply-2",
        role: "assistant" as const,
        text: "Second reply",
        createdAt: at(3),
        parentId: "turn-2"
      },
      {
        ...base,
        id: "turn-3",
        role: "user" as const,
        text: "Third question",
        createdAt: at(4),
        parentId: "reply-2"
      },
      {
        ...base,
        id: "reply-3",
        role: "assistant" as const,
        text: "Third reply",
        createdAt: at(5),
        parentId: "turn-3"
      }
    ]
  };
}

test("editing a middle turn hangs the fork off the same parent and keeps the old tail", async () => {
  const conversation = sixTurnRecord();
  const history = fakeHistory([conversation]);
  const appended: Message[] = [];
  const removed: string[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const root = await render(history);
  const edits = root.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-edit-message"
  );
  expect(edits).toHaveLength(3);

  // Edit the second prompt, which is not a root: its parent is reply-1.
  await act(async () => {
    edits[1]?.props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onChange({ target: { value: "Second question, rewritten" } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });

  // Nothing is removed, and the fork is a sibling of turn-2: it names turn-2's
  // parent, not turn-2, so the two share the branch point above them.
  expect(removed).toEqual([]);
  const [fork, reply] = appended;
  expect(fork?.parentId).toBe("reply-1");
  expect(fork?.branchAt).toBe(fork?.createdAt);
  expect(reply?.parentId).toBe(fork?.id);

  const full = [...conversation.messages, ...appended];
  // The default branch is the fork, and only the turns above it carry over.
  expect(branchPath(full).map((turn) => turn.message.id)).toEqual([
    "turn-1",
    "reply-1",
    fork?.id,
    reply?.id
  ]);
  // The old branch still holds the original prompt and its whole tail.
  expect(branchPath(full, { "reply-1": "turn-2" }).map((turn) => turn.message.id)).toEqual([
    "turn-1",
    "reply-1",
    "turn-2",
    "reply-2",
    "turn-3",
    "reply-3"
  ]);
  root.unmount();
});

test("a fork on a device whose clock is behind still sorts last", async () => {
  const conversation: Conversation = {
    ...newConversation("gpt-oss-120b", "Clock skew"),
    id: "conversation-skew"
  };
  // The newest row was written by a device whose clock is years ahead.
  const future = "2099-01-01T00:00:00.000Z";
  const base = {
    conversationId: conversation.id,
    deviceId: "fast-device",
    status: "complete" as const
  };
  const recordWithFutureRow: ConversationRecord = {
    ...conversation,
    messages: [
      { ...base, id: "prompt", role: "user" as const, text: "Original prompt", createdAt: future },
      {
        ...base,
        id: "answer",
        role: "assistant" as const,
        text: "Original answer",
        createdAt: "2099-01-01T00:00:01.000Z",
        parentId: "prompt"
      }
    ]
  };
  const history = fakeHistory([recordWithFutureRow]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };

  const root = await render(history);
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onChange({ target: { value: "Edited on the slow device" } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });

  const [fork] = appended;
  expect(fork?.branchAt).toBe(fork?.createdAt);
  expect(fork?.createdAt > future).toBe(true);
  // Opening the conversation again follows the newest sibling: the edit.
  expect(
    branchPath([...recordWithFutureRow.messages, ...appended]).map((turn) => turn.message.id)
  ).toEqual([fork?.id, appended[1]?.id]);
  root.unmount();
});

test("a refused fork leaves the editor open with the rewrite", async () => {
  const history = fakeHistory([sixTurnRecord()]);
  history.appendMessage = async () => {
    throw new Error("the store refused the fork");
  };

  const root = await render(history);
  const edits = root.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-edit-message"
  );
  await act(async () => {
    edits[0]?.props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onChange({ target: { value: "This text must survive" } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });

  // The save was refused, but the editor is still there with the text.
  expect(root.root.findByProps({ "data-testid": "m1-edit-field" }).props.value).toBe(
    "This text must survive"
  );
  expect(visibleText(root.root)).toContain("The edited message couldn't be saved");
  root.unmount();
});

test("copying the conversation copies the branch on screen, not the whole tree", async () => {
  const writes: string[] = [];
  const root = await render(fakeHistory([branchedRecord()]), {
    writeText: async (value) => {
      writes.push(value);
    }
  });

  const copy = () =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Copy conversation");

  await act(async () => {
    copy()?.props.onClick();
    await Promise.resolve();
  });
  expect(writes[0]).toContain("subject line for the chase email");
  expect(writes[0]).not.toContain("subject line for the invoice email");

  // The older branch is the one on screen now, and that is what a copy is.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-branch-previous" }).props.onClick();
    await Promise.resolve();
  });
  await act(async () => {
    copy()?.props.onClick();
    await Promise.resolve();
  });
  expect(writes[1]).toContain("subject line for the invoice email");
  expect(writes[1]).not.toContain("subject line for the chase email");
  root.unmount();
});

/* -------------------------------------------------------------------------- */
/* Regenerate — a second answer to the same prompt, as a sibling              */
/* -------------------------------------------------------------------------- */

/** One prompt and the answer it already has: what a regenerate replaces. */
function exchangeRecord(): ConversationRecord {
  const conversation: Conversation = {
    ...newConversation("gpt-oss-120b", "Invoice subject"),
    id: "conversation-exchange"
  };
  const base = {
    conversationId: conversation.id,
    deviceId: "device",
    status: "complete" as const
  };

  return {
    ...conversation,
    messages: [
      {
        ...base,
        id: "turn-1",
        role: "user" as const,
        text: "subject line for the invoice email",
        createdAt: "2026-11-27T09:00:00.000Z"
      },
      {
        ...base,
        id: "reply-1",
        role: "assistant" as const,
        text: "Invoice for November",
        createdAt: "2026-11-27T09:01:00.000Z",
        parentId: "turn-1"
      }
    ]
  };
}

/** Lets the pending save, dispatch and repaint settle before asserting. */
async function settleTurn(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

test("regenerating a reply forks it and keeps the answer it replaced", async () => {
  const conversation = exchangeRecord();
  const history = fakeHistory([conversation]);
  const appended: Message[] = [];
  const removed: string[] = [];
  const contexts: string[][] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const streamChat: typeof streamM1Chat = async (_client, context, model, options) => {
    contexts.push(context.map((message) => `${message.role}:${message.content}`));
    options?.onRequestStarted?.();
    options?.onDelta?.("Invoice for December");
    return { text: "Invoice for December", model };
  };

  const root = await render(history, { streamChat });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  // Nothing is deleted: the answer the reader had is still stored, and the new
  // one is written beside it rather than over it.
  expect(removed).toEqual([]);
  const [fork] = appended;
  expect(fork?.role).toBe("assistant");
  expect(fork?.text).toBe("Invoice for December");
  // The same parent as the answer it replaces, so both answer one prompt.
  expect(fork?.parentId).toBe("turn-1");
  // A fork records when it forked, which orders it after the stored answer.
  expect(fork?.branchAt).toBe(fork?.createdAt);

  // The question is asked again, not extended: the context ends at the prompt
  // and does not carry the answer being replaced.
  expect(contexts).toHaveLength(1);
  expect(contexts[0]?.at(-1)).toBe("user:subject line for the invoice email");
  expect(contexts[0]?.some((line) => line.includes("Invoice for November"))).toBe(false);

  // The store's new state, as the shell sees it once the write lands.
  await act(async () => {
    root.update(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={streamChat}
        storage={null}
        history={fakeHistory([
          { ...conversation, messages: [...conversation.messages, ...appended] }
        ])}
      />
    );
    await Promise.resolve();
  });

  // Two versions of this reply, and the new attempt is the one on screen.
  expect(root.root.findByProps({ "data-testid": "m1-branch-nav" }).props["aria-label"]).toBe(
    "2 versions of this reply"
  );
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-branch-count" }))
      .replace(/\s+/g, " ")
      .trim()
  ).toBe("2 of 2");
  expect(visibleText(root.root)).toContain("Invoice for December");
  expect(visibleText(root.root)).not.toContain("Invoice for November");

  // Switching shows the reply it replaced, and only that one.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-branch-previous" }).props.onClick();
    await Promise.resolve();
  });
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-branch-count" }))
      .replace(/\s+/g, " ")
      .trim()
  ).toBe("1 of 2");
  expect(visibleText(root.root)).toContain("Invoice for November");
  expect(visibleText(root.root)).not.toContain("Invoice for December");
  root.unmount();
});

test("a failed regenerate keeps the answer it replaced and says so", async () => {
  const history = fakeHistory([exchangeRecord()]);
  const appended: Message[] = [];
  const removed: string[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const root = await render(history, {
    streamChat: async (_client, _context, _model, options) => {
      options?.onRequestStarted?.();
      options?.onDelta?.("Half a December");
      throw new ChatFailure("protocol", "chat completion stream had a frame that was not JSON");
    }
  });

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  // Nothing was written and nothing was removed, so the branch on screen is the
  // one the reader already had.
  expect(appended).toEqual([]);
  expect(removed).toEqual([]);
  expect(root.root.findAllByProps({ "data-testid": "m1-branch-nav" })).toHaveLength(0);
  expect(visibleText(root.root)).toContain("Invoice for November");
  expect(visibleText(root.root)).not.toContain("Half a December");

  // The failure is reported as a regenerate, not as an unanswered prompt, and
  // it offers nothing to retry: there is no turn waiting for an answer.
  const notice = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(notice.props.role).toBe("alert");
  expect(visibleText(notice)).toContain("Regenerate failed");
  expect(visibleText(notice)).toContain("chat completion stream had a frame that was not JSON");
  expect(
    root.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "Retry last turn"
    )
  ).toHaveLength(0);
  root.unmount();
});

test("a failed middle regenerate reports under the reply it asked again", async () => {
  const history = fakeHistory([sixTurnRecord()]);
  const root = await render(history, {
    streamChat: async (_client, _context, _model, options) => {
      options?.onRequestStarted?.();
      throw new ChatFailure("protocol", "the regenerated reply failed");
    }
  });

  const [firstReply] = root.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-regenerate-reply"
  );
  await act(async () => {
    firstReply?.props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  const notice = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(visibleText(notice)).toContain("Regenerate failed");

  // The note follows the reply, so the reply's actions take their own line
  // instead of staying in the exchange gap; the note is below their 44px
  // targets rather than painted through them.
  const reply = root.root.find(
    (node) => node.type === M1AssistantMessage && node.props.text === "First reply"
  );
  expect(reply.findByProps({ "data-testid": "m1-message-actions" }).props.className).not.toContain(
    "absolute"
  );

  // The note belongs to the first reply, so it comes before the second
  // exchange — not after the last reply at the end of the transcript.
  const text = visibleText(root.root);
  expect(text.indexOf("First reply")).toBeLessThan(text.indexOf("Regenerate failed"));
  expect(text.indexOf("Regenerate failed")).toBeLessThan(text.indexOf("Second question"));
  expect(text.indexOf("Regenerate failed")).toBeLessThan(text.indexOf("Third reply"));
  root.unmount();
});

test("a regenerate that resolves with no text says so and keeps the answer", async () => {
  const history = fakeHistory([exchangeRecord()]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };

  const root = await render(history, {
    streamChat: async (_client, _context, model, options) => {
      options?.onRequestStarted?.();
      return { text: "   ", model };
    }
  });

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  // Nothing was stored, so the earlier answer stays and the attempt explains
  // itself. Without a turn of its own, a fork has no unanswered prompt to
  // carry that note.
  expect(appended).toEqual([]);
  expect(visibleText(root.root)).toContain("Invoice for November");
  expect(visibleText(root.root)).not.toContain("Invoice for December");
  const notice = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(visibleText(notice)).toContain("Regenerate failed");
  expect(visibleText(notice)).toContain("The attempt produced no reply.");
  expect(visibleText(notice)).toContain("The earlier answer is still here.");

  const reply = root.root.find(
    (node) => node.type === M1AssistantMessage && node.props.text === "Invoice for November"
  );
  expect(reply.findByProps({ "data-testid": "m1-message-actions" }).props.className).not.toContain(
    "absolute"
  );
  root.unmount();
});

test("stopping a regenerate keeps the partial attempt beside the answer", async () => {
  const history = fakeHistory([exchangeRecord()]);
  const appended: Message[] = [];
  const removed: string[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  let emit!: (delta: string) => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      emit = (delta) => options?.onDelta?.(delta);
      const fail = () => reject(new ChatFailure("aborted", "stopped"));
      if (options?.signal?.aborted) fail();
      else options?.signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render(history, { streamChat: waitingStream });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });
  await act(async () => {
    emit("Invoice for ");
  });
  await settleTurn(60);

  // Escape is the composer's Stop, and it aborts the controller `dispatch`
  // created: a regenerate is stopped by the same path as a send.
  await act(async () => {
    root.root.findByType("textarea").props.onKeyDown({
      key: "Escape",
      shiftKey: false,
      preventDefault() {},
      nativeEvent: { isComposing: false }
    });
    await Promise.resolve();
  });
  await settleTurn();

  // What arrived is kept as its own branch, and the answer it replaced is
  // untouched: a stop never trades one version for the other.
  expect(removed).toEqual([]);
  const [partial] = appended;
  expect(partial?.role).toBe("assistant");
  expect(partial?.text).toBe("Invoice for ");
  expect(partial?.parentId).toBe("turn-1");
  expect(partial?.branchAt).toBe(partial?.createdAt);
  root.unmount();
});

test("a regenerated reply stores one version and announces its completion once", async () => {
  const history = fakeHistory([exchangeRecord()]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };

  let emit!: (delta: string) => void;
  let finish!: () => void;
  const waitingStream: typeof streamM1Chat = (_client, _context, model, options) =>
    new Promise((resolve) => {
      emit = (delta) => options?.onDelta?.(delta);
      finish = () => resolve({ text: "Invoice for December", model });
    });

  const root = await render(history, { streamChat: waitingStream });
  const control = root.root.findByProps({ "data-testid": "m1-regenerate-reply" });
  const regenerate = control.props.onClick;
  await act(async () => {
    regenerate();
    await Promise.resolve();
  });

  // The one live region is the transcript's polite log, and it holds the reply
  // back until the turn is complete: `aria-busy` defers the announcement and
  // the live turn is hidden from it, so no token is spoken.
  const log = root.root.findByProps({ "data-testid": "m1-message-log" });
  expect(log.props["aria-live"]).toBe("polite");
  expect(log.props["aria-relevant"]).toBe("additions");
  expect(log.props["aria-busy"]).toBe(true);

  // The log's live-region attributes are checked below. The status is the
  // reliable version context — the earlier answer is still stored beside the
  // new one — and it fires once per stored version.
  const announcement = () =>
    visibleText(root.root.findByProps({ "data-testid": "m1-turn-announcement" })).trim();
  expect(root.root.findByProps({ "data-testid": "m1-turn-announcement" }).props.role).toBe(
    "status"
  );
  expect(announcement()).toBe("");

  await act(async () => {
    emit("Invoice for ");
  });
  // The live turn paints through the pacer; give it room to reveal the short line.
  await settleTurn(600);

  const live = root.root.findByProps({ "data-testid": "m1-streaming-turn" });
  expect(live.props["aria-hidden"]).toBe("true");
  expect(live.props["aria-live"]).toBe("off");
  expect(live.props["inert"]).toBe("");
  // The live turn is painted where the reply was, not after the transcript.
  expect(root.root.findAllByProps({ "data-testid": "m1-regenerating-turn" })).toHaveLength(1);
  expect(visibleText(root.root)).toContain("Invoice for");
  // The old answer is not on screen beside its replacement while the new one
  // streams; it is still stored and returns if the attempt fails.
  expect(visibleText(root.root)).not.toContain("Invoice for November");
  // Nothing was committed mid-stream, so the log has no addition to announce
  // and the completion region is still silent.
  expect(appended).toEqual([]);
  expect(announcement()).toBe("");
  // The control belonged to the reply that is no longer painted, so a stale
  // press from it cannot start a second fork.
  expect(root.root.findAllByProps({ "data-testid": "m1-regenerate-reply" })).toHaveLength(0);
  // The handler from the reply that was replaced still refuses a second fork.
  await act(async () => {
    regenerate();
    await Promise.resolve();
  });
  expect(appended).toEqual([]);

  await act(async () => {
    emit("December");
    finish();
    await Promise.resolve();
  });
  // The final words drain through the pacer and settle their reveal before
  // the version commits.
  await settleTurn(300);

  expect(root.root.findByProps({ "data-testid": "m1-message-log" }).props["aria-busy"]).toBe(false);
  expect(root.root.findAllByProps({ "data-testid": "m1-streaming-turn" })).toHaveLength(0);
  // One stored reply: one addition for the log to announce, not one per token.
  expect(appended).toHaveLength(1);
  expect(appended[0]?.text).toBe("Invoice for December");
  // And one completion sentence, once the version is actually stored.
  expect(announcement()).toBe("New version ready. The earlier answer is still here.");
  root.unmount();
});

test("stopping a regenerate with nothing received says Stopped, not failed", async () => {
  const history = fakeHistory([exchangeRecord()]);
  const appended: Message[] = [];
  const removed: string[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const fail = () => reject(new ChatFailure("aborted", "stopped"));
      if (options?.signal?.aborted) {
        fail();
        return;
      }
      options?.signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render(history, { streamChat: waitingStream });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });

  // Escape is the reader's own Stop. Nothing had arrived, so there is no new
  // version to keep and the answer that was already here is untouched.
  await act(async () => {
    root.root.findByType("textarea").props.onKeyDown({
      key: "Escape",
      shiftKey: false,
      preventDefault() {},
      nativeEvent: { isComposing: false }
    });
    await Promise.resolve();
  });
  await settleTurn();

  expect(appended).toEqual([]);
  expect(removed).toEqual([]);
  expect(visibleText(root.root)).toContain("Invoice for November");

  // A stop is not a failure: it is labelled the way a stopped send is, and it
  // does not claim the attempt failed or that the reply was cut short.
  const notice = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(notice.props.role).toBe("alert");
  expect(visibleText(notice)).toContain("Stopped");
  expect(visibleText(notice)).toContain("The earlier answer is still here.");
  expect(visibleText(notice)).not.toContain("Regenerate failed");
  expect(visibleText(notice)).not.toContain("didn't finish arriving");
  root.unmount();
});

test("a regenerate whose reply the store refuses keeps the answer it replaced", async () => {
  const history = fakeHistory([exchangeRecord()]);
  const removed: string[] = [];
  history.appendMessage = async () => {
    throw new Error("the store refused the write");
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const root = await render(history, {
    streamChat: async (_client, _context, model, options) => {
      options?.onRequestStarted?.();
      options?.onDelta?.("Invoice for December");
      return { text: "Invoice for December", model };
    }
  });

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  // The refusal is about the write, not the request, so it says so and does not
  // claim the new version exists. Nothing is deleted either way.
  expect(removed).toEqual([]);
  expect(root.root.findAllByProps({ "data-testid": "m1-branch-nav" })).toHaveLength(0);
  expect(visibleText(root.root)).toContain("Invoice for November");
  expect(visibleText(root.root)).not.toContain("Invoice for December");

  const notice = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(visibleText(notice)).toContain("Not saved");
  expect(visibleText(notice)).toContain("The new version couldn't be saved.");
  expect(visibleText(notice)).toContain("The earlier answer is still here.");
  expect(visibleText(notice)).not.toContain("Regenerate failed");
  // No prompt is waiting for an answer, so there is nothing to retry or discard.
  expect(
    root.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "Retry last turn"
    )
  ).toHaveLength(0);
  root.unmount();
});

test("a regenerate that times out with nothing received keeps the earlier answer", async () => {
  const history = fakeHistory([exchangeRecord()]);
  const appended: Message[] = [];
  const removed: string[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const waitingStream: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const fail = () => reject(new ChatFailure("timeout", "timed out"));
      if (options?.signal?.aborted) {
        fail();
        return;
      }
      options?.signal?.addEventListener("abort", fail, { once: true });
    });

  const root = await render(history, { streamChat: waitingStream, chatTimeoutMs: 5 });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn(40);

  expect(appended).toEqual([]);
  expect(removed).toEqual([]);
  expect(visibleText(root.root)).toContain("Invoice for November");

  // The timeout is reported as a regenerate that failed, and it names the bound
  // it hit and what survived it.
  const notice = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(visibleText(notice)).toContain("Regenerate failed");
  expect(visibleText(notice)).toContain("timed out after less than a second");
  expect(visibleText(notice)).toContain("The earlier answer is still here.");
  root.unmount();
});

test("a store refusal is not labelled with the attempt that ran before it", async () => {
  const history = fakeHistory([exchangeRecord()]);
  history.appendMessage = async () => {
    throw new Error("the store refused the write");
  };

  const root = await render(history, {
    streamChat: async () => {
      throw new ChatFailure("protocol", "the reply could not be read");
    }
  });

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  // The regenerate really did fail, and its own note says which attempt it was.
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-turn-error" }))).toContain(
    "Regenerate failed"
  );

  // An unrelated edit is refused by the store. The label travels with the
  // failure, so this describes the edit instead of inheriting the attempt that
  // ran before it — which is what used to happen.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onChange({ target: { value: "subject line, revised" } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  const notice = visibleText(root.root.findByProps({ "data-testid": "m1-turn-error" }));
  expect(notice).toContain("Not saved");
  expect(notice).toContain("The edited message couldn't be saved");
  expect(notice).not.toContain("Regenerate failed");
  root.unmount();
});

test("a reply with no prompt above it carries no regenerate control", async () => {
  const conversation: Conversation = {
    ...newConversation("gpt-oss-120b", "Orphan answer"),
    id: "conversation-orphan"
  };
  const root = await render(
    fakeHistory([
      {
        ...conversation,
        messages: [
          {
            conversationId: conversation.id,
            deviceId: "device",
            status: "complete" as const,
            id: "orphan-reply",
            role: "assistant" as const,
            text: "An answer with no question",
            createdAt: "2026-11-27T11:00:00.000Z"
          }
        ]
      }
    ])
  );

  expect(visibleText(root.root)).toContain("An answer with no question");
  // There is nothing above it to ask again, so the control is not drawn at all
  // rather than drawn, enabled, and returning in silence.
  expect(root.root.findAllByProps({ "data-testid": "m1-regenerate-reply" })).toHaveLength(0);
  root.unmount();
});

test("a message queued during a regenerate drains when the new version lands", async () => {
  const conversation = exchangeRecord();
  const history = fakeHistory([conversation]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };

  const contexts: string[][] = [];
  const pending: Array<(text: string) => void> = [];
  const streamChat: typeof streamM1Chat = (_client, context, model) => {
    contexts.push(context.map((message) => `${message.role}:${message.content}`));
    return new Promise((resolve) => {
      pending.push((text) => resolve({ text, model }));
    });
  };

  const root = await render(history, { streamChat });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-regenerate-reply" }).props.onClick();
    await Promise.resolve();
  });

  // Typed while the new version streams. The caption promises it sends after
  // the reply, and a regenerate is a reply.
  await submit(root, "And what is due next?");
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-queue-caption" }))
      .replace(/\s+/g, " ")
      .trim()
  ).toBe("1 message queued · sends in order after each reply");
  expect(contexts).toHaveLength(1);

  await act(async () => {
    pending[0]?.("Invoice for December");
    await Promise.resolve();
  });
  await settleTurn(20);

  // The queue drained by itself, continuing the branch the new version is on
  // rather than the answer it replaced.
  expect(contexts).toHaveLength(2);
  expect(contexts[1]?.at(-2)).toBe("assistant:Invoice for December");
  expect(contexts[1]?.at(-1)).toBe("user:And what is due next?");

  await act(async () => {
    pending[1]?.("Quarterly invoice");
    await Promise.resolve();
  });
  await settleTurn(20);

  expect(appended.map((message) => `${message.role}:${message.text}`)).toEqual([
    "assistant:Invoice for December",
    "user:And what is due next?",
    "assistant:Quarterly invoice"
  ]);
  expect(root.root.findAllByProps({ "data-testid": "m1-queue-item" })).toHaveLength(0);
  root.unmount();
});

test("regenerating a middle reply keeps every later turn behind the arrows", async () => {
  const conversation = sixTurnRecord();
  const history = fakeHistory([conversation]);
  const appended: Message[] = [];
  const removed: string[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  history.removeMessage = async (_conversationId, messageId) => {
    removed.push(messageId);
  };

  const streamChat: typeof streamM1Chat = async (_client, _context, model, options) => {
    options?.onRequestStarted?.();
    options?.onDelta?.("Second reply, again");
    return { text: "Second reply, again", model };
  };

  const root = await render(history, { streamChat });
  const controls = root.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-regenerate-reply"
  );
  expect(controls).toHaveLength(3);
  await act(async () => {
    controls[1]?.props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  // The fork answers the same prompt as the reply it replaces, and nothing was
  // deleted: every turn below it is still stored on the branch it belonged to.
  expect(removed).toEqual([]);
  expect(appended.map((message) => message.text)).toEqual(["Second reply, again"]);
  expect(appended[0]?.parentId).toBe("turn-2");
  expect(conversation.messages.map((message) => message.id)).toContain("reply-3");

  await act(async () => {
    root.update(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={streamChat}
        storage={null}
        history={fakeHistory([
          { ...conversation, messages: [...conversation.messages, ...appended] }
        ])}
      />
    );
    await Promise.resolve();
  });

  // The branch point moved, so the visible path ends at the new version: the
  // turns below it belong to the answer it replaced.
  expect(visibleText(root.root)).toContain("Second reply, again");
  expect(visibleText(root.root)).not.toContain("Third question");
  expect(visibleText(root.root)).not.toContain("Third reply");
  expect(root.root.findByProps({ "data-testid": "m1-branch-nav" }).props["aria-label"]).toBe(
    "2 versions of this reply"
  );
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-branch-count" }))
      .replace(/\s+/g, " ")
      .trim()
  ).toBe("2 of 2");

  // Stepping back is the whole recovery, and the tail comes with it.
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-branch-previous" }).props.onClick();
    await Promise.resolve();
  });
  expect(visibleText(root.root)).toContain("Second reply");
  expect(visibleText(root.root)).toContain("Third question");
  expect(visibleText(root.root)).toContain("Third reply");
  expect(visibleText(root.root)).not.toContain("Second reply, again");
  root.unmount();
});

test("a stored message's synced photos render in the transcript", async () => {
  const base = record("conversation-a", "Invoice");
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const recordWithPhoto: ConversationRecord = {
    ...base,
    messages: [{ ...base.messages[0]!, attachments: [attachment] }]
  };
  const root = await render(fakeHistory([recordWithPhoto]));

  const photos = root.root.findAllByProps({ "data-testid": "m1-user-photo" });
  expect(photos).toHaveLength(1);
  expect(photos[0]?.props.src).toBe("data:image/png;base64,iVBORw0KGgo=");
  expect(photos[0]?.props.alt).toBe("invoice.png");
  root.unmount();
});

test("a synced photo is sent in the next request's context", async () => {
  const base = record("conversation-a", "Invoice");
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const recordWithPhoto: ConversationRecord = {
    ...base,
    model: "gpt-4o",
    messages: [{ ...base.messages[0]!, attachments: [attachment] }]
  };
  const history = fakeHistory([recordWithPhoto]);
  const contexts: (readonly ContextMessage[])[] = [];
  const streamChat: typeof streamM1Chat = async (_client, context, model, options) => {
    contexts.push(context);
    options?.onRequestStarted?.();
    return { text: "seen", model };
  };
  const root = await render(history, {
    connect: async () => multimodalConnection,
    streamChat
  });
  await settleTurn();
  await submit(root, "What is this?");
  await settleTurn();

  expect(contexts).toHaveLength(1);
  const userContent = contexts[0]
    ?.filter((message) => message.role === "user")
    .flatMap((message) => (typeof message.content === "string" ? [] : message.content));
  expect(userContent).toContainEqual({
    type: "image_url",
    image_url: { url: "data:image/png;base64,iVBORw0KGgo=" }
  });
  root.unmount();
});

test("sending a photo stores it on the synced message row", async () => {
  const PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
  const conversation = { ...exchangeRecord(), model: "gpt-4o" };
  const history = fakeHistory([conversation]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  const root = await render(history, {
    connect: async () => multimodalConnection,
    processPhoto: async (file) =>
      photoDraftFromResult(file, { type: "image/png", data: PNG_BASE64 })
  });
  await settleTurn();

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
  await settleTurn();

  const user = appended.find((message) => message.role === "user");
  expect(user?.attachments).toEqual([
    expect.objectContaining({
      type: "image/png",
      name: "invoice.png",
      description: "",
      data: PNG_BASE64
    })
  ]);
  root.unmount();
});

test("editing a user turn keeps its synced photos on the fork", async () => {
  const base = record("conversation-a", "Invoice");
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const conversation: ConversationRecord = {
    ...base,
    model: "gpt-4o",
    messages: [{ ...base.messages[0]!, attachments: [attachment] }]
  };
  const history = fakeHistory([conversation]);
  const appended: Message[] = [];
  history.appendMessage = async (_conversation, message) => {
    appended.push(message);
  };
  const root = await render(history, { connect: async () => multimodalConnection });
  await settleTurn();

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick();
  });
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onChange({ target: { value: "What does this photo show?" } });
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });
  await settleTurn();

  const fork = appended.find((message) => message.role === "user");
  expect(fork?.text).toBe("What does this photo show?");
  expect(fork?.attachments).toEqual([attachment]);
  const rendered = root.root.findAllByProps({ "data-testid": "m1-user-photo" });
  expect(rendered[0]?.props.src).toBe("data:image/png;base64,iVBORw0KGgo=");
  root.unmount();
});

test("switching a conversation's model saves it through the history", async () => {
  const conversation = record("conversation-a", "Alpha");
  const history = fakeHistory([conversation]);
  const switched: Array<[string, string]> = [];
  history.setConversationModel = async (conversationId, model) => {
    switched.push([conversationId, model]);
  };

  const root = await render(history, { connect: async () => catalogConnection });

  const trigger = root.root.findByProps({ "data-testid": "m1-model-picker-trigger" });
  expect(trigger.props["aria-label"]).toContain("GPT-OSS 120B");
  await act(async () => {
    trigger.props.onClick();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });

  const choice = root.root.findAllByProps({ "data-testid": "m1-model-option" })[1]!;
  await act(async () => {
    choice.props.onClick();
    await Promise.resolve();
  });

  expect(switched).toEqual([["conversation-a", "deepseek-v4-1-flash"]]);
  root.unmount();
});
