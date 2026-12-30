import { expect, test } from "bun:test";
import type { ConversationRecord } from "./conversationStore";
import { branchPath } from "./chat/branches";
import { M1_INSTRUCTIONS_MAX, writeInstructions, type InstructionStorage } from "./instructions";
import {
  appendMessage,
  branchConversation,
  buildContext,
  buildContextWithPhotos,
  createFork,
  createMessage,
  estimateTokens,
  newConversation,
  orderedMessages,
  titleFromPrompt,
  type Message
} from "./session";

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: "id",
    conversationId: "conversation",
    role: "user",
    text: "text",
    createdAt: "2026-11-27T10:00:00.000Z",
    deviceId: "device",
    status: "complete",
    ...overrides
  };
}

function conversation(
  turns: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>
): Message[] {
  return turns.map((turn, index) =>
    message({
      id: `m${index}`,
      role: turn.role,
      text: turn.text,
      createdAt: `2026-11-27T10:00:${String(index).padStart(2, "0")}.000Z`
    })
  );
}

test("orders messages by createdAt, then deviceId, then id", () => {
  const ordered = orderedMessages([
    message({ id: "b", createdAt: "2026-11-27T10:00:00.001Z" }),
    message({ id: "z", createdAt: "2026-11-27T10:00:00.000Z", deviceId: "b" }),
    message({ id: "y", createdAt: "2026-11-27T10:00:00.000Z", deviceId: "a" }),
    message({ id: "a", createdAt: "2026-11-27T10:00:00.000Z", deviceId: "a" })
  ]);

  expect(ordered.map((item) => item.id)).toEqual(["a", "y", "z", "b"]);
});

test("carries the whole conversation into chat context in order", () => {
  const messages = [
    message({ id: "1", role: "user", text: "A" }),
    message({ id: "2", role: "assistant", text: "B", createdAt: "2026-11-27T10:00:01.000Z" }),
    message({ id: "3", role: "user", text: "C", createdAt: "2026-11-27T10:00:02.000Z" })
  ];

  expect(buildContext(messages, undefined, "")).toEqual([
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
    { role: "user", content: "C" }
  ]);
});

test("keeps a conversation that fits the budget unchanged", () => {
  const messages = conversation([
    { role: "user", text: "hello" },
    { role: "assistant", text: "hi" },
    { role: "user", text: "again" }
  ]);

  const built = buildContext(messages, 1000, "");

  expect(built.messages).toEqual([
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
    { role: "user", content: "again" }
  ]);
  expect(built.dropped).toBe(0);
  expect(built.overBudget).toBe(false);
});

test("drops the oldest messages first when the budget is tight", () => {
  const messages = conversation([
    { role: "user", text: "u0" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" },
    { role: "assistant", text: "a3" },
    { role: "user", text: "u4" }
  ]);

  const built = buildContext(messages, 15, "");

  expect(built.messages).toEqual([
    { role: "user", content: "u2" },
    { role: "assistant", content: "a3" },
    { role: "user", content: "u4" }
  ]);
  expect(built.dropped).toBe(2);
  expect(built.messages.length + built.dropped).toBe(messages.length);
  expect(built.estimatedTokens).toBe(15);
  expect(built.overBudget).toBe(false);
});

test("never starts the retained window with an assistant message", () => {
  const messages = conversation([
    { role: "user", text: "u0" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" },
    { role: "assistant", text: "a3" },
    { role: "user", text: "u4" }
  ]);

  const built = buildContext(messages, 10, "");

  expect(built.messages).toEqual([{ role: "user", content: "u4" }]);
  expect(built.dropped).toBe(4);
  expect(built.overBudget).toBe(false);
});

test("keeps an oversized final user turn and reports the overflow", () => {
  const text = "x".repeat(400);
  const messages = conversation([{ role: "user", text }]);

  const built = buildContext(messages, 10, "");

  expect(built.messages).toEqual([{ role: "user", content: text }]);
  expect(built.dropped).toBe(0);
  expect(built.estimatedTokens).toBe(104);
  expect(built.overBudget).toBe(true);
});

test("keeps the final user turn when the last message is an assistant reply", () => {
  const messages = conversation([
    { role: "user", text: "u0" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" },
    { role: "assistant", text: "a3" }
  ]);

  const built = buildContext(messages, 0, "");

  expect(built.messages).toEqual([
    { role: "user", content: "u2" },
    { role: "assistant", content: "a3" }
  ]);
  expect(built.dropped).toBe(2);
  expect(built.overBudget).toBe(true);
});

test("estimates tokens monotonically", () => {
  let previous = 0;
  for (let length = 0; length <= 64; length += 1) {
    const tokens = estimateTokens("x".repeat(length));
    expect(tokens).toBeGreaterThanOrEqual(previous);
    previous = tokens;
  }

  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("abcd")).toBe(1);
  expect(estimateTokens("abcde")).toBe(2);
});

test("estimates at least one token per non-ASCII code point", () => {
  const cjk = "你好世界".repeat(10);
  const emoji = "😀".repeat(10);

  expect(estimateTokens(cjk)).toBeGreaterThanOrEqual([...cjk].length);
  expect(estimateTokens(emoji)).toBeGreaterThanOrEqual([...emoji].length);
  expect(estimateTokens("😀")).toBe(1);
  expect(estimateTokens("abcd")).toBe(1);
});

test("keeps the newest message instead of returning an empty window", () => {
  const messages = conversation([
    { role: "assistant", text: "first" },
    { role: "assistant", text: "second" }
  ]);

  const built = buildContext(messages, 1000, "");

  expect(built.messages).toEqual([{ role: "assistant", content: "second" }]);
  expect(built.dropped).toBe(1);
  expect(built.overBudget).toBe(true);
});

test("produces the same window for the same input", () => {
  const messages = conversation([
    { role: "user", text: "u0" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" },
    { role: "assistant", text: "a3" },
    { role: "user", text: "u4" }
  ]);

  expect(buildContext(messages, 10, "")).toEqual(buildContext(messages, 10, ""));
});

test("returns an empty window for an empty conversation", () => {
  expect(buildContext([], 100, "")).toEqual({
    messages: [],
    dropped: 0,
    estimatedTokens: 0,
    overBudget: false
  });
});

test("appends one message without mutating the input", () => {
  const conversation = newConversation("model", "title");
  const before: Message[] = [];
  const after = appendMessage(before, conversation, {
    role: "user",
    text: "hello",
    deviceId: "device"
  });

  expect(before).toHaveLength(0);
  expect(after).toHaveLength(1);
  expect(after[0]?.conversationId).toBe(conversation.id);
  expect(after[0]?.status).toBe("complete");
  expect(after[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
});

test("keeps append order when two messages share a millisecond", () => {
  const conversation = newConversation("model", "title");
  const user = appendMessage([], conversation, {
    role: "user",
    text: "question",
    deviceId: "device"
  })[0] as Message;
  const assistant = appendMessage([user], conversation, {
    role: "assistant",
    text: "answer",
    deviceId: "device"
  })[1] as Message;

  expect(assistant.createdAt > user.createdAt).toBe(true);
  expect(orderedMessages([assistant, user]).map((message) => message.role)).toEqual([
    "user",
    "assistant"
  ]);
});

test("a fork sorts by its own timestamp, not the editing device's clock", () => {
  const conversation = newConversation("model", "title");
  // The newest row came from a device whose clock is ahead of this one. A
  // wall-clock fork time would sort before it and the edit would read as
  // reverted after a reload.
  const fromTheFuture = message({
    id: "newest",
    createdAt: "2099-01-01T00:00:00.000Z",
    deviceId: "fast-device"
  });

  const fork = createFork(
    conversation,
    [fromTheFuture],
    {
      role: "user",
      text: "edited",
      deviceId: "behind-device"
    },
    new Date("2026-12-01T00:00:00.000Z")
  );

  expect(fork.createdAt > fromTheFuture.createdAt).toBe(true);
  // The fork orders by the timestamp it was given, so it sorts after the
  // turn it replaces whatever the local clock says.
  expect(fork.branchAt).toBe(fork.createdAt);
});

test("turns the first prompt into a bounded title", () => {
  expect(titleFromPrompt("  hello   world \n")).toBe("hello world");
  expect(titleFromPrompt("   ")).toBe("Untitled");

  const long = titleFromPrompt("x".repeat(80));
  expect(long).toHaveLength(48);
  expect(long.endsWith("…")).toBe(true);
});

/**
 * A minimal storage stand-in. Bun provides no `localStorage`, so a test that
 * exercises the real read path has to install one and remove it afterwards.
 */
function memoryStorage(): InstructionStorage & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    }
  };
}

function withinStorage<T>(storage: InstructionStorage, run: () => T): T {
  const target = globalThis as { localStorage?: InstructionStorage };
  const hadStorage = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const original = target.localStorage;

  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    return run();
  } finally {
    if (hadStorage) {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original });
    } else {
      delete target.localStorage;
    }
  }
}

test("sends no system message when no instruction is configured", () => {
  const messages = conversation([{ role: "user", text: "hello" }]);

  const built = buildContext(messages, 1000, "");

  expect(built.messages).toEqual([{ role: "user", content: "hello" }]);
  expect(built.messages.some((message) => message.role === "system")).toBe(false);
});

test("sends the shipped default ahead of the conversation", () => {
  const messages = conversation([{ role: "user", text: "hello" }]);

  const built = withinStorage(memoryStorage(), () => buildContext(messages));

  expect(built[0]?.role).toBe("system");
  expect(built[0]?.content).toMatch(/^Today is \d{4}-\d{2}-\d{2}\. Be direct and concise/);
  expect(built.slice(1)).toEqual([{ role: "user", content: "hello" }]);
});

test("sends the stored override in place of the default", () => {
  const storage = memoryStorage();
  writeInstructions({ kind: "custom", text: "Answer in French." }, storage);

  const built = withinStorage(storage, () =>
    buildContext(conversation([{ role: "user", text: "hi" }]), 1000)
  );

  expect(built.messages[0]).toEqual({ role: "system", content: "Answer in French." });
  expect(
    built.messages.some(
      (message) => typeof message.content === "string" && message.content.includes("Today is")
    )
  ).toBe(false);
  expect(built.messages[1]).toEqual({ role: "user", content: "hi" });
});

test("sends nothing when the stored override is empty and the default is off", () => {
  const storage = memoryStorage();
  writeInstructions({ kind: "none" }, storage);

  const built = withinStorage(storage, () =>
    buildContext(conversation([{ role: "user", text: "hi" }]), 1000)
  );

  expect(built.messages).toEqual([{ role: "user", content: "hi" }]);
});

test("never truncates the instruction away, however tight the budget", () => {
  const messages = conversation([
    { role: "user", text: "u0" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" },
    { role: "assistant", text: "a3" },
    { role: "user", text: "u4" }
  ]);

  const built = buildContext(messages, 1, "Pinned instruction.");

  expect(built.messages[0]).toEqual({ role: "system", content: "Pinned instruction." });
  expect(built.messages.slice(1)).toEqual([{ role: "user", content: "u4" }]);
  expect(built.dropped).toBe(4);
  expect(built.overBudget).toBe(true);
});

test("does not charge the instruction to the conversation budget", () => {
  const messages = conversation([{ role: "user", text: "u0" }]);

  const without = buildContext(messages, 10, "");
  const withInstruction = buildContext(messages, 10, "x".repeat(400));

  expect(withInstruction.messages.slice(1)).toEqual([...without.messages]);
  expect(withInstruction.dropped).toBe(without.dropped);

  // Trimming ignores the instruction, but the overflow report counts it: the
  // request that leaves the page really does carry both parts.
  expect(withInstruction.estimatedTokens).toBeGreaterThan(without.estimatedTokens);
  expect(withInstruction.overBudget).toBe(true);
  expect(without.overBudget).toBe(false);
});

test("caps an oversized instruction before it is sent", () => {
  const built = buildContext(
    conversation([{ role: "user", text: "hi" }]),
    1000,
    "x".repeat(M1_INSTRUCTIONS_MAX + 100)
  );

  expect(built.messages[0]?.content).toHaveLength(M1_INSTRUCTIONS_MAX);
});

test("sends no system message for an empty conversation", () => {
  expect(buildContext([], 100, "Pinned instruction.")).toEqual({
    messages: [],
    dropped: 0,
    estimatedTokens: 0,
    overBudget: false
  });
});

const BRANCH_NOW = new Date("2026-12-03T12:00:00.000Z");

const ATTACHMENT = {
  id: "attachment-1",
  type: "image/png",
  name: "invoice.png",
  size: 1024,
  description: "An invoice",
  data: "AAAA"
} as const;

test("a message carries its photos into the synced row", () => {
  const conversationRecord = newConversation("gpt-4o", "Invoice");
  const created = createMessage(conversationRecord, [], {
    role: "user",
    text: "What is this?",
    deviceId: "device-1",
    attachments: [ATTACHMENT]
  });

  expect(created.attachments).toEqual([ATTACHMENT]);

  const plain = createMessage(conversationRecord, [], {
    role: "user",
    text: "Hello",
    deviceId: "device-1"
  });
  expect("attachments" in plain).toBe(false);
});

/** The conversation a branch is taken from: pinned, archived, in a project. */
function branchSource(): ConversationRecord {
  return {
    id: "source-conversation",
    title: "Invoice subject",
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T10:00:00.000Z",
    pinnedAt: "2026-11-28T10:00:00.000Z",
    archivedAt: "2026-11-29T10:00:00.000Z",
    projectId: "project-1",
    messages: [
      message({
        id: "p1",
        conversationId: "source-conversation",
        role: "user",
        text: "Invoice subject",
        createdAt: "2026-11-27T10:00:00.000Z"
      }),
      message({
        id: "p2",
        conversationId: "source-conversation",
        role: "assistant",
        text: "Draft the invoice email.",
        createdAt: "2026-11-27T10:00:01.000Z"
      }),
      message({
        id: "p3",
        conversationId: "source-conversation",
        role: "user",
        text: "chase email",
        createdAt: "2026-11-27T10:00:02.000Z",
        attachments: [ATTACHMENT]
      }),
      message({
        id: "p4",
        conversationId: "source-conversation",
        role: "assistant",
        text: "Here is the chase email.",
        createdAt: "2026-11-27T10:00:03.000Z"
      })
    ]
  };
}

test("refuses to branch an empty path", () => {
  expect(() => branchConversation(branchSource(), [], BRANCH_NOW)).toThrow(RangeError);
});

test("copies the chosen path into a new conversation with fresh ids", () => {
  const source = branchSource();
  const path = source.messages.slice(0, 3);

  const branch = branchConversation(source, path, BRANCH_NOW);

  expect(branch.id).not.toBe(source.id);
  expect(branch.id).toHaveLength(22);
  expect(branch.messages).toHaveLength(path.length);
  expect(branch.messages.map((turn) => turn.id)).not.toEqual(path.map((turn) => turn.id));
  expect(new Set(branch.messages.map((turn) => turn.id)).size).toBe(path.length);
  expect(branch.messages.every((turn) => turn.conversationId === branch.id)).toBe(true);
  expect(branch.forkedFromConversationId).toBe(source.id);
  expect(branch.forkedFromMessageId).toBe(path[path.length - 1]?.id);
});

test("rewires every copy to the copy before it and leaves the first one a root", () => {
  const source = branchSource();

  const branch = branchConversation(source, source.messages, BRANCH_NOW);

  expect(branch.messages[0]?.parentId).toBeUndefined();
  expect("parentId" in branch.messages[0]!).toBe(false);
  for (let index = 1; index < branch.messages.length; index += 1) {
    expect(branch.messages[index]?.parentId).toBe(branch.messages[index - 1]?.id);
  }
  // A copy is never a fork marker, so no turn carries the sibling order field.
  expect(branch.messages.some((turn) => "branchAt" in turn)).toBe(false);
});

test("preserves role, text, time, device, status, and attachments", () => {
  const source = branchSource();
  const path = source.messages.slice(0, 3);

  const branch = branchConversation(source, path, BRANCH_NOW);

  const carried = (messages: readonly Message[]) =>
    messages.map(({ role, text, createdAt, deviceId, status, attachments }) => ({
      role,
      text,
      createdAt,
      deviceId,
      status,
      attachments
    }));

  expect(carried(branch.messages)).toEqual(carried(path));
  expect(branch.messages[2]?.attachments).toEqual([ATTACHMENT]);
});

test("inherits the model and project, drops the pin and archive, and dates the chat now", () => {
  const source = branchSource();

  const branch = branchConversation(source, source.messages, BRANCH_NOW);

  expect(branch.model).toBe(source.model);
  expect(branch.projectId).toBe("project-1");
  expect("pinnedAt" in branch).toBe(false);
  expect("archivedAt" in branch).toBe(false);
  expect(branch.createdAt).toBe(BRANCH_NOW.toISOString());
});

test("derives the title from the prompt at the branch point", () => {
  const source = branchSource();

  const branch = branchConversation(source, source.messages.slice(0, 3), BRANCH_NOW);

  expect(branch.title).toBe("chase email");
});

test("suffixes the title when the branch point repeats the parent title", () => {
  const source = branchSource();

  const branch = branchConversation(source, source.messages.slice(0, 1), BRANCH_NOW);

  expect(branch.title).toBe("Invoice subject · branch");
});

test("suffixes the title when the path holds no prompt", () => {
  const source = branchSource();

  const branch = branchConversation(source, [source.messages[1] as Message], BRANCH_NOW);

  expect(branch.title).toBe("Invoice subject · branch");
});

test("clamps the suffixed fallback title to the column's limit", () => {
  const source = { ...branchSource(), title: "t".repeat(100) };

  const branch = branchConversation(source, [source.messages[1] as Message], BRANCH_NOW);

  // The fallback appends ` · branch`; a 100-character source would otherwise
  // write 109 characters into a 100-character column.
  expect(branch.title).toHaveLength(100);
  expect(branch.title.endsWith("\u2026")).toBe(true);
});

test("the copy is linear under branchPath", () => {
  const source = branchSource();

  const branch = branchConversation(source, source.messages, BRANCH_NOW);
  const turns = branchPath(branch.messages);

  expect(turns.map((turn) => turn.message.text)).toEqual(source.messages.map((turn) => turn.text));
  expect(turns.every((turn) => turn.count === 1)).toBe(true);
});

test("photo context sends user content parts and keeps images out of assistant turns", () => {
  const messages = [
    message({
      id: "u1",
      role: "user",
      text: "What is this?",
      createdAt: "2026-11-27T10:00:00.000Z"
    }),
    message({
      id: "a1",
      role: "assistant",
      text: "A receipt.",
      createdAt: "2026-11-27T10:00:01.000Z"
    })
  ];
  const photos = new Map([
    ["u1", [{ type: "image/png" as const, data: "AAAA" }]],
    ["a1", [{ type: "image/png" as const, data: "AAAA" }]]
  ]);
  expect(buildContextWithPhotos(messages, photos, "")).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
      ]
    },
    { role: "assistant", content: "A receipt." }
  ]);
});

test("buildContext pins the composed instruction and memory block through budget trimming", () => {
  const messages = conversation([
    { role: "user", text: "u0" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" }
  ]);
  const instruction = "i".repeat(M1_INSTRUCTIONS_MAX);
  const block = "What you remember about the user:\n- Prefers tea";

  const without = buildContext(messages, 10, instruction);
  const withMemory = buildContext(messages, 10, instruction, block);

  expect(without.messages[0]).toEqual({ role: "system", content: instruction });
  expect(withMemory.messages[0]).toEqual({
    role: "system",
    content: `${instruction}\n\n${block}`
  });
  expect(withMemory.messages.slice(1)).toEqual(without.messages.slice(1));
  expect(withMemory.dropped).toBe(without.dropped);
});

test("buildContext sends memory alone when there is no instruction", () => {
  const messages = conversation([{ role: "user", text: "hi" }]);
  const block = "What you remember about the user:\n- Prefers tea";

  expect(buildContext(messages, 100, "", block).messages).toEqual([
    { role: "system", content: block },
    { role: "user", content: "hi" }
  ]);
  expect(buildContext(messages, 100, "", "").messages).toEqual([{ role: "user", content: "hi" }]);
});

test("buildContextWithPhotos composes the memory block into the pinned system message", () => {
  const messages = [
    message({
      id: "u1",
      role: "user",
      text: "What is this?",
      createdAt: "2026-11-27T10:00:00.000Z"
    })
  ];
  const photos = new Map([["u1", [{ type: "image/png" as const, data: "AAAA" }]]]);
  const block = "What you remember about the user:\n- Prefers tea";

  const built = buildContextWithPhotos(messages, photos, "Answer briefly.", block);
  expect(built[0]).toEqual({
    role: "system",
    content: `Answer briefly.\n\n${block}`
  });
  expect(built[1]).toEqual({
    role: "user",
    content: [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
    ]
  });

  // Existing three-argument callers are unchanged.
  expect(buildContextWithPhotos(messages, photos, "Answer briefly.")).toEqual(
    buildContextWithPhotos(messages, photos, "Answer briefly.", "")
  );
});

test("older photos are omitted once the request photo budget is full", () => {
  const oldPhoto = { type: "image/jpeg" as const, data: "A".repeat(2_000_000) };
  const newPhoto = { type: "image/jpeg" as const, data: "B".repeat(2_000_000) };
  const messages = [
    message({ id: "old", role: "user", text: "old", createdAt: "2026-11-27T10:00:00.000Z" }),
    message({ id: "new", role: "user", text: "new", createdAt: "2026-11-27T10:00:01.000Z" })
  ];
  const built = buildContextWithPhotos(
    messages,
    new Map([
      ["old", [oldPhoto]],
      ["new", [newPhoto]]
    ]),
    ""
  );
  expect(built[0]).toEqual({ role: "user", content: "old" });
  expect(Array.isArray(built[1]?.content)).toBe(true);
});
