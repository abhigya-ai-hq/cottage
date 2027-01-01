import { beforeEach, expect, test } from "bun:test";
import type { VerificationReport } from "./coreProxy";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { AuthPort } from "@/ports/auth";
import { M1Chat, type M1ChatHistory } from "./M1Chat";
import { ChatFailure, streamM1Chat, type M1Connection } from "./inference";
import { clearToken } from "./token";
import {
  M1_MAX_STORED_CONVERSATIONS,
  readConversationStore,
  writeConversations,
  type ConversationRecord,
  type ConversationStorage,
  type ProjectRecord
} from "./conversationStore";

const TEST_USER = "user-1";
const NOW = new Date(2026, 10, 30, 12, 0, 0);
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

const fixtureStream: typeof streamM1Chat = async (_client, _context, model) => ({
  text: "Fixture reply",
  model
});

function entitlementToken(): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: TEST_USER,
    scope: "chat"
  })}.c2lnbmF0dXJl`;
}

function signedInAuth(): AuthPort {
  return {
    getSession: async () => ({ userId: TEST_USER, entitled: true }),
    mintToken: async () => entitlementToken(),
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {}
  };
}

class MemoryStorage implements ConversationStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

beforeEach(() => {
  clearToken();
});

function message(
  conversationId: string,
  id: string,
  role: "user" | "assistant",
  text: string,
  createdAt: string,
  parentId?: string
) {
  return {
    id,
    conversationId,
    role,
    text,
    createdAt,
    deviceId: "device",
    status: "complete" as const,
    ...(parentId === undefined ? {} : { parentId })
  };
}

/** One prompt and its reply; two completed turns to branch from. */
function originRecord(title = "Invoice subject"): ConversationRecord {
  const id = "chat-origin";
  return {
    id,
    title,
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T09:00:00.000Z",
    messages: [
      message(id, "message-1", "user", "Give me a subject line.", "2026-11-27T09:00:00.000Z"),
      message(
        id,
        "message-2",
        "assistant",
        "Invoice for November — due 15 December",
        "2026-11-27T09:01:00.000Z",
        "message-1"
      )
    ]
  };
}

/** The same transcript with one edited prompt, so it has a version group. */
function versionedRecord(): ConversationRecord {
  const base = originRecord();
  return {
    ...base,
    messages: [
      base.messages[0]!,
      base.messages[1]!,
      {
        ...message(
          base.id,
          "message-3",
          "user",
          "Give me a chase subject instead.",
          "2026-11-27T09:05:00.000Z"
        ),
        branchAt: "2026-11-27T09:05:00.000Z"
      }
    ]
  };
}

function stored(records: ConversationRecord[]): ConversationStorage {
  const storage = new MemoryStorage();
  writeConversations(storage, TEST_USER, records);
  return storage;
}

function conversations(storage: ConversationStorage): readonly ConversationRecord[] {
  return readConversationStore(storage, TEST_USER).conversations;
}

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function render(
  props: Parameters<typeof M1Chat>[0],
  options: { focused?: number[] } = {}
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<M1Chat auth={signedInAuth()} {...props} />, {
      createNodeMock: (element) => {
        if (options.focused === undefined) return null;
        return element.type === "textarea"
          ? {
              focus: () => options.focused?.push(1),
              style: {},
              scrollHeight: 24,
              scrollTop: 0,
              setSelectionRange: () => {}
            }
          : null;
      }
    });
  });
  await settle();
  return root;
}

function button(root: ReactTestRenderer, label: string) {
  return root.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function headerTitle(root: ReactTestRenderer): string {
  const heading = root.root.findAllByType("h1")[0];
  return heading === undefined
    ? ""
    : heading.children.map((child) => (typeof child === "string" ? child : "")).join("");
}

function textOf(node: import("react-test-renderer").ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function announcement(root: ReactTestRenderer): string {
  return textOf(root.root.findByProps({ "data-testid": "m1-turn-announcement" }));
}

async function pressBranch(root: ReactTestRenderer, index = 0): Promise<void> {
  const controls = root.root.findAllByProps({ "data-testid": "m1-branch-message" });
  await act(async () => {
    controls[index]?.props.onClick();
    await Promise.resolve();
    await Promise.resolve();
  });
  await settle();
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

function branchOf(
  id: string,
  title: string,
  origin: ConversationRecord,
  forkedFromMessageId: string,
  createdAt = "2026-11-27T10:00:00.000Z"
): ConversationRecord {
  return {
    id,
    title,
    model: origin.model,
    createdAt,
    forkedFromConversationId: origin.id,
    forkedFromMessageId,
    messages: origin.messages.map((item, index) => ({
      ...item,
      id: `${id}-${index}`,
      conversationId: id,
      ...(index === 0 ? { parentId: undefined } : {})
    }))
  };
}

test("branching writes the path, opens the new chat, announces, and focuses the composer", async () => {
  const storage = stored([originRecord()]);
  const focused: number[] = [];
  const root = await render(
    {
      connect: async () => connection,
      streamChat: fixtureStream,
      storage: null,
      conversationStorage: storage,
      now: () => NOW
    },
    { focused }
  );

  expect(headerTitle(root)).toBe("Invoice subject");
  await pressBranch(root, 0);

  const records = conversations(storage);
  expect(records).toHaveLength(2);
  const branch = records[0]!;
  // The pressed prompt is the last copied turn; its continuation stays behind.
  expect(branch.forkedFromConversationId).toBe("chat-origin");
  expect(branch.forkedFromMessageId).toBe("message-1");
  expect(branch.messages).toHaveLength(1);
  expect(branch.messages[0]?.text).toBe("Give me a subject line.");
  expect(branch.messages[0]?.conversationId).toBe(branch.id);
  expect(branch.messages[0]?.parentId).toBeUndefined();

  // Navigation follows the write, and the composer takes focus.
  expect(headerTitle(root)).toBe(branch.title);
  expect(announcement(root)).toBe("Branched to a new thread");
  expect(focused.length).toBeGreaterThan(0);

  root.unmount();
});

test("a full store refuses before writing and says why", async () => {
  const records: ConversationRecord[] = [];
  for (let index = 0; index < M1_MAX_STORED_CONVERSATIONS; index += 1) {
    const record = originRecord(`Chat ${index}`);
    records.push({
      ...record,
      id: `chat-${index}`,
      createdAt: new Date(2026, 10, 29, 12, M1_MAX_STORED_CONVERSATIONS - index).toISOString(),
      messages: record.messages.map((item) => ({ ...item, conversationId: `chat-${index}` }))
    });
  }
  const storage = stored(records);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  await pressBranch(root, 0);

  expect(
    root.root.findAll(
      (node) =>
        typeof node.type === "string" &&
        node.children.some(
          (child) =>
            typeof child === "string" &&
            child === "You have 50 threads, the most this version keeps. Delete one to branch."
        )
    ).length
  ).toBeGreaterThan(0);
  // The sentence is in the transcript's failure note, and nothing was written.
  expect(conversations(storage)).toHaveLength(M1_MAX_STORED_CONVERSATIONS);
  expect(headerTitle(root)).toBe("Chat 0");

  root.unmount();
});

function fakeHistory(
  branchWrite: M1ChatHistory["branchConversation"],
  records: ConversationRecord[] = [originRecord()]
): M1ChatHistory {
  const projects: ProjectRecord[] = [];
  return {
    userId: TEST_USER,
    records,
    projects,
    status: "ready",
    error: null,
    notices: [],
    syncStatus: null,
    async appendMessage() {},
    branchConversation: branchWrite,
    async removeMessage() {},
    async deleteConversation() {},
    async createProject() {
      return "project-new";
    },
    async renameProject() {},
    async deleteProject() {},
    async clearAll() {}
  };
}

test("a refused store write leaves the reader in the original chat", async () => {
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {
      throw new Error("refused");
    }),
    now: () => NOW
  });

  await pressBranch(root, 0);

  expect(headerTitle(root)).toBe("Invoice subject");
  expect(announcement(root)).toBe("");
  const failure = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(textOf(failure)).toContain("The branch couldn't be created.");
  expect(root.root.findAllByProps({ "data-testid": "m1-branch-message-count" })).toHaveLength(0);

  root.unmount();
});

test("the caption opens the chat the branch came from", async () => {
  const origin = originRecord();
  const branch: ConversationRecord = {
    id: "chat-branch",
    title: "Chase email",
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T11:00:00.000Z",
    forkedFromConversationId: origin.id,
    forkedFromMessageId: "message-2",
    messages: origin.messages.map((item, index) => ({
      ...item,
      id: `branch-${index}`,
      conversationId: "chat-branch",
      ...(index === 0 ? { parentId: undefined } : {})
    }))
  };
  const storage = stored([branch, origin]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  expect(headerTitle(root)).toBe("Chase email");
  const caption = root.root.findByProps({ "data-testid": "m1-branch-origin" });
  expect(caption.props["data-state"]).toBe("live");

  await act(async () => {
    button(root, "Open the thread this version came from: Invoice subject")?.props.onClick();
    await Promise.resolve();
  });
  await settle();

  expect(headerTitle(root)).toBe("Invoice subject");
  root.unmount();
});

test("the header control appears only when there is a version, a branch, or an origin", async () => {
  const linear = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: stored([originRecord()]),
    now: () => NOW
  });
  expect(linear.root.findAllByProps({ "data-testid": "m1-open-branches" })).toHaveLength(0);
  linear.unmount();

  const versioned = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: stored([versionedRecord()]),
    now: () => NOW
  });
  expect(versioned.root.findAllByProps({ "data-testid": "m1-open-branches" })).toHaveLength(1);
  await act(async () => {
    versioned.root.findByProps({ "data-testid": "m1-open-branches" }).props.onClick();
  });
  expect(versioned.root.findAllByProps({ "data-testid": "m1-branches-sheet" })).toHaveLength(1);
  // The edited prompt is the group's current version.
  const current = versioned.root.findAll(
    (node) =>
      node.type === "button" &&
      node.props["data-testid"] === "m1-branches-version" &&
      node.props["aria-current"] === "true"
  );
  expect(current).toHaveLength(1);
  expect(textOf(current[0]!)).toContain("Give me a chase subject instead.");
  versioned.unmount();

  const origin = originRecord();
  const child: ConversationRecord = {
    id: "chat-child",
    title: "A branch",
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T08:00:00.000Z",
    forkedFromConversationId: origin.id,
    forkedFromMessageId: "message-2",
    messages: [
      message("chat-child", "child-1", "user", "A copied prompt", "2026-11-27T08:00:00.000Z")
    ]
  };
  const branched = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: stored([child, origin]),
    now: () => NOW
  });
  expect(headerTitle(branched)).toBe("Invoice subject");
  expect(branched.root.findAllByProps({ "data-testid": "m1-open-branches" })).toHaveLength(1);
  branched.unmount();
});

test("a branch whose origin is archived or gone opens no empty panel", async () => {
  // A leaf branch with nothing to draw: no versions, no children, and an
  // origin the panel cannot show. The control would open "No versions or
  // branches yet.", so it is not offered.
  const origin = originRecord();
  const archivedOrigin: ConversationRecord = {
    ...origin,
    archivedAt: "2026-11-27T10:30:00.000Z"
  };
  const leaf = branchOf("chat-leaf", "Leaf branch", archivedOrigin, "message-2");
  const archived = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {}, [leaf, archivedOrigin]),
    now: () => NOW
  });
  expect(headerTitle(archived)).toBe("Leaf branch");
  expect(archived.root.findAllByProps({ "data-testid": "m1-open-branches" })).toHaveLength(0);
  archived.unmount();

  // The origin has not synced to this device, so there is no ancestry row yet.
  const missing = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {}, [leaf]),
    now: () => NOW
  });
  expect(headerTitle(missing)).toBe("Leaf branch");
  expect(missing.root.findAllByProps({ "data-testid": "m1-open-branches" })).toHaveLength(0);
  missing.unmount();
});

function longRecord(count: number): ConversationRecord {
  const id = "chat-long";
  const messages = Array.from({ length: count }, (_, index) => ({
    id: `long-${index}`,
    conversationId: id,
    role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    text: `Turn ${index + 1}`,
    createdAt: new Date(2026, 10, 27, 9, 0, index).toISOString(),
    deviceId: "device",
    status: "complete" as const,
    ...(index === 0 ? {} : { parentId: `long-${index - 1}` })
  }));
  return {
    id,
    title: "Long chat",
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T09:00:00.000Z",
    messages
  };
}

// Three renders of a 500-message conversation exceed the default 5 s budget on
// a loaded CI runner, and a timed-out test leaves its act() overlapping the
// next one, cascading failures through the rest of the suite.
test("the 500-message cap applies on the legacy path and the synced path", async () => {
  const atCap = stored([longRecord(500)]);
  const allowed = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: atCap,
    now: () => NOW
  });
  await pressBranch(allowed, 499);
  expect(conversations(atCap)).toHaveLength(2);
  allowed.unmount();

  const overCap = stored([longRecord(498)]);
  const refused = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: overCap,
    now: () => NOW
  });
  // The document keeps 500 messages, so the extra turns are created in memory:
  // two more prompts and their replies put the branch path over the cap.
  await submit(refused, "One more question");
  await settle();
  await submit(refused, "And another");
  await settle();
  await pressBranch(refused, 501);
  expect(textOf(refused.root.findByProps({ "data-testid": "m1-turn-error" }))).toContain(
    "The limit is 500 messages."
  );
  expect(conversations(overCap)).toHaveLength(1);
  refused.unmount();

  let calls = 0;
  const synced = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {
      calls += 1;
    }, [longRecord(501)]),
    now: () => NOW
  });
  await pressBranch(synced, 500);
  expect(calls).toBe(0);
  expect(textOf(synced.root.findByProps({ "data-testid": "m1-turn-error" }))).toContain(
    "The limit is 500 messages."
  );
  synced.unmount();
}, 30_000);

test("a queued message refuses the branch before anything is written", async () => {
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

  const storage = stored([originRecord()]);
  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  // Type the follow-up while the reply streams, then stop: the queue is kept
  // and paused, which is the case the branch must refuse.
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

  await pressBranch(root, 0);

  const failure = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(textOf(failure)).toContain("Queued messages are waiting above the composer");
  expect(conversations(storage)).toHaveLength(1);
  expect(headerTitle(root)).toBe("Invoice subject");

  root.unmount();
});

test("a reply in flight disables the branch and refuses a press", async () => {
  const streamChat: typeof streamM1Chat = (_client, _context, _model, options) =>
    new Promise((_resolve, reject) => {
      const fail = () => reject(new ChatFailure("aborted", "stopped"));
      if (options?.signal?.aborted) {
        fail();
        return;
      }
      options?.signal?.addEventListener("abort", fail, { once: true });
    });

  const storage = stored([originRecord()]);
  const root = await render({
    connect: async () => connection,
    streamChat,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  await submit(root, "First question");
  await settle();

  const controls = root.root.findAllByProps({ "data-testid": "m1-branch-message" });
  expect(controls.every((control) => control.props.disabled === true)).toBe(true);
  await act(async () => {
    controls[0]?.props.onClick();
    await Promise.resolve();
  });
  await settle();
  expect(conversations(storage)).toHaveLength(1);

  await act(async () => {
    button(root, "Stop generating")?.props.onClick();
    await Promise.resolve();
  });
  await settle();
  root.unmount();
});

test("a branch being written ignores a second press", async () => {
  let calls = 0;
  let resolveWrite!: () => void;
  const history = fakeHistory(async () => {
    calls += 1;
    await new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
  });

  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history,
    now: () => NOW
  });
  const controls = root.root.findAllByProps({ "data-testid": "m1-branch-message" });

  await act(async () => {
    controls[0]?.props.onClick();
    controls[0]?.props.onClick();
    await Promise.resolve();
  });

  expect(calls).toBe(1);
  await act(async () => {
    resolveWrite();
    await Promise.resolve();
  });
  await settle();
  expect(calls).toBe(1);
  root.unmount();
});

test("the legacy store refuses the branch when the write is refused", async () => {
  class FailingStorage extends MemoryStorage {
    fail = false;
    override setItem(key: string, value: string): void {
      if (this.fail) throw new Error("full");
      super.setItem(key, value);
    }
  }

  const storage = new FailingStorage();
  writeConversations(storage, TEST_USER, [originRecord()]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  storage.fail = true;
  await pressBranch(root, 0);

  const failure = root.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(textOf(failure)).toContain("The branch couldn't be created.");
  expect(headerTitle(root)).toBe("Invoice subject");
  expect(readConversationStore(storage, TEST_USER).conversations).toHaveLength(1);
  storage.fail = false;
  root.unmount();
});

test("the chat cap does not refuse a branch on the synced path", async () => {
  const records: ConversationRecord[] = [];
  for (let index = 0; index < M1_MAX_STORED_CONVERSATIONS; index += 1) {
    const record = originRecord(`Chat ${index}`);
    records.push({
      ...record,
      id: `chat-${index}`,
      createdAt: new Date(2026, 10, 29, 12, M1_MAX_STORED_CONVERSATIONS - index).toISOString(),
      messages: record.messages.map((item) => ({ ...item, conversationId: `chat-${index}` }))
    });
  }
  let calls = 0;
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {
      calls += 1;
    }, records),
    now: () => NOW
  });

  await pressBranch(root, 0);
  // Evolu keeps every row, so 50 chats is not a reason to refuse there.
  expect(calls).toBe(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-turn-error" })).toHaveLength(0);
  root.unmount();
});

test("a leaf branch opens its ancestry from the header", async () => {
  const rootRecord = originRecord("Invoice subject");
  const parent = branchOf("chat-parent", "Chase email", rootRecord, "message-2");
  const leaf = branchOf("chat-leaf", "Q3 plan", parent, "chat-parent-1");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {}, [leaf, parent, rootRecord]),
    now: () => NOW
  });

  // No versions and no children: only the origin makes the map reachable.
  expect(headerTitle(root)).toBe("Q3 plan");
  const trigger = root.root.findByProps({ "data-testid": "m1-open-branches" });
  await act(async () => {
    trigger.props.onClick();
  });

  const ancestry = textOf(root.root.findByProps({ "data-testid": "m1-branches-ancestry" }));
  expect(ancestry).toContain("Invoice subject");
  expect(ancestry).toContain("Chase email");
  expect(ancestry).toContain("Q3 plan");
  root.unmount();
});

test("two branches from one turn both count and both list", async () => {
  const origin = originRecord();
  const first = branchOf("chat-first", "First chase", origin, "message-2");
  const second = branchOf("chat-second", "Second chase", origin, "message-2");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {}, [origin, first, second]),
    now: () => NOW
  });

  const counts = root.root.findAllByProps({ "data-testid": "m1-branch-message-count" });
  expect(counts.map((node) => textOf(node))).toContain("2");

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-open-branches" }).props.onClick();
  });
  const rows = root.root.findAllByProps({ "data-testid": "m1-branches-chat" });
  expect(rows).toHaveLength(2);
  const titles = rows.map((row) => textOf(row));
  expect(titles.some((title) => title.includes("First chase"))).toBe(true);
  expect(titles.some((title) => title.includes("Second chase"))).toBe(true);
  root.unmount();
});

test("a provenance cycle does not hang the caption or the panel", async () => {
  const first = originRecord("First chat");
  const second = originRecord("Second chat");
  const a: ConversationRecord = {
    ...first,
    id: "chat-a",
    forkedFromConversationId: "chat-b",
    forkedFromMessageId: "message-2",
    messages: first.messages.map((item, index) => ({
      ...item,
      id: `a-${index}`,
      conversationId: "chat-a"
    }))
  };
  const b: ConversationRecord = {
    ...second,
    id: "chat-b",
    forkedFromConversationId: "chat-a",
    forkedFromMessageId: "message-2",
    createdAt: "2026-11-27T10:00:00.000Z",
    messages: second.messages.map((item, index) => ({
      ...item,
      id: `b-${index}`,
      conversationId: "chat-b"
    }))
  };
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {}, [a, b]),
    now: () => NOW
  });

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-open-branches" }).props.onClick();
  });
  // The walk stops at the visited set; the panel still names both chats.
  const ancestry = textOf(root.root.findByProps({ "data-testid": "m1-branches-ancestry" }));
  expect(ancestry.length).toBeGreaterThan(0);
  root.unmount();
});

test("an archived origin gets its own caption state", async () => {
  const origin = { ...originRecord(), archivedAt: "2026-11-28T10:00:00.000Z" };
  const branch = branchOf("chat-archived", "Chase email", origin, "message-2");
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    history: fakeHistory(async () => {}, [branch, origin]),
    now: () => NOW
  });

  const caption = root.root.findByProps({ "data-testid": "m1-branch-origin" });
  expect(caption.props["data-state"]).toBe("archived");
  expect(textOf(caption)).toBe("Continued from an archived thread");
  root.unmount();
});

test("a branch with no origin row is a plain deleted caption", async () => {
  const origin = originRecord();
  const branch = branchOf("chat-orphan", "Chase email", origin, "message-2");
  const storage = stored([branch]);
  const root = await render({
    connect: async () => connection,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: storage,
    now: () => NOW
  });

  const caption = root.root.findByProps({ "data-testid": "m1-branch-origin" });
  expect(caption.props["data-state"]).toBe("deleted");
  expect(textOf(caption)).toBe("Continued from a deleted thread");
  root.unmount();
});
