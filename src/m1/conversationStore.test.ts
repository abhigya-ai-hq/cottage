import { expect, test } from "bun:test";
import {
  M1_CONVERSATION_SCHEMA_VERSION,
  M1_MAX_STORED_CONVERSATIONS,
  M1_MAX_STORED_MESSAGES,
  clearConversationStore,
  conversationQuarantineKey,
  conversationStorageKey,
  hasQuarantinedConversations,
  quarantineConversationDocument,
  readConversationStore,
  writeConversations,
  type ConversationRecord,
  type ConversationStorage
} from "./conversationStore";
import { appendMessage, newConversation, type Message } from "./session";

const USER = "user-a";

class MemoryStorage implements ConversationStorage {
  private readonly values = new Map<string, string>();
  failReads = false;
  failWrites = false;
  failRemoves = false;

  getItem(key: string): string | null {
    if (this.failReads) throw new Error("storage read failed");
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("quota exceeded");
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    if (this.failRemoves) throw new Error("storage remove failed");
    this.values.delete(key);
  }
}

function conversationWith(prompt: string): ConversationRecord {
  const conversation = newConversation("gpt-oss-120b", prompt);
  const messages = appendMessage([], conversation, {
    role: "user",
    text: prompt,
    deviceId: "device"
  });

  return { ...conversation, messages };
}

function recordAt(id: string, activity: string, text = id): ConversationRecord {
  return {
    id,
    title: id,
    model: "gpt-oss-120b",
    createdAt: activity,
    messages: [
      {
        id: `${id}-message`,
        conversationId: id,
        role: "user",
        text,
        createdAt: activity,
        deviceId: "device",
        status: "complete"
      }
    ]
  };
}

function messagesFor(conversation: ConversationRecord, count: number): Message[] {
  const messages: Message[] = [];
  for (let index = 0; index < count; index += 1) {
    messages.push(
      ...appendMessage(messages, conversation, {
        role: "user",
        text: `message ${index}`,
        deviceId: "device"
      }).slice(-1)
    );
  }
  return messages;
}

test("writes a versioned document and reads it back", () => {
  const storage = new MemoryStorage();
  const conversation = conversationWith("hello");

  expect(writeConversations(storage, USER, [conversation])).toEqual({
    saved: true,
    truncated: false,
    truncatedConversations: false,
    truncatedMessages: false
  });

  const raw = JSON.parse(storage.getItem(conversationStorageKey(USER)) ?? "{}");
  expect(raw.version).toBe(M1_CONVERSATION_SCHEMA_VERSION);
  expect(Object.keys(raw.conversations[0]).sort()).toEqual([
    "createdAt",
    "id",
    "messages",
    "model",
    "title"
  ]);
  expect(Object.keys(raw.conversations[0].messages[0]).sort()).toEqual([
    "conversationId",
    "createdAt",
    "deviceId",
    "id",
    "role",
    "status",
    "text"
  ]);

  expect(readConversationStore(storage, USER)).toEqual({
    status: "ok",
    conversations: [conversation]
  });
});

test("removes live and quarantined documents when the list becomes empty", () => {
  const storage = new MemoryStorage();
  expect(writeConversations(storage, USER, [conversationWith("hello")]).saved).toBe(true);
  storage.setItem(conversationQuarantineKey(USER), "quarantine");
  expect(storage.getItem(conversationStorageKey(USER))).not.toBeNull();
  expect(hasQuarantinedConversations(storage, USER)).toBe(true);

  expect(writeConversations(storage, USER, [])).toEqual({
    saved: true,
    truncated: false,
    truncatedConversations: false,
    truncatedMessages: false
  });
  expect(storage.getItem(conversationStorageKey(USER))).toBeNull();
  expect(storage.getItem(conversationQuarantineKey(USER))).toBeNull();
  expect(readConversationStore(storage, USER)).toEqual({ status: "empty", conversations: [] });
});

test("clear removes both the live and quarantined documents", () => {
  const storage = new MemoryStorage();
  storage.setItem(conversationStorageKey(USER), "live");
  storage.setItem(conversationQuarantineKey(USER), "quarantine");

  expect(clearConversationStore(storage, USER)).toBe(true);
  expect(storage.getItem(conversationStorageKey(USER))).toBeNull();
  expect(storage.getItem(conversationQuarantineKey(USER))).toBeNull();
});

test("reports clear failures", () => {
  const storage = new MemoryStorage();
  storage.failRemoves = true;
  storage.setItem(conversationQuarantineKey(USER), "quarantine");

  expect(clearConversationStore(storage, USER)).toBe(false);
  expect(storage.getItem(conversationQuarantineKey(USER))).toBe("quarantine");
});

test("reports an unknown schema instead of treating it as empty", () => {
  const storage = new MemoryStorage();
  const raw = JSON.stringify({ version: M1_CONVERSATION_SCHEMA_VERSION + 1, conversations: [] });
  storage.setItem(conversationStorageKey(USER), raw);

  expect(readConversationStore(storage, USER)).toEqual({
    status: "unsupported",
    conversations: [],
    raw,
    version: M1_CONVERSATION_SCHEMA_VERSION + 1
  });
  expect(storage.getItem(conversationStorageKey(USER))).toBe(raw);
});

test("quarantines an unreadable document without deleting the original", () => {
  const storage = new MemoryStorage();
  const raw = "{not json";
  storage.setItem(conversationStorageKey(USER), raw);

  expect(readConversationStore(storage, USER)).toEqual({
    status: "unreadable",
    conversations: [],
    reason: "json",
    raw
  });
  expect(quarantineConversationDocument(storage, USER, raw, "unreadable")).toBe(true);

  const quarantine = JSON.parse(storage.getItem(conversationQuarantineKey(USER)) ?? "{}");
  expect(quarantine.reason).toBe("unreadable");
  expect(quarantine.data).toBe(raw);
  expect(storage.getItem(conversationStorageKey(USER))).toBe(raw);
});

test("reports a storage read failure instead of deleting", () => {
  const storage = new MemoryStorage();
  storage.failReads = true;

  expect(readConversationStore(storage, USER)).toEqual({
    status: "unreadable",
    conversations: [],
    reason: "storage"
  });
});

test("reports nested malformed v1 data as partial before a write", () => {
  const storage = new MemoryStorage();
  const conversation = conversationWith("hello");
  const raw = JSON.stringify({
    version: M1_CONVERSATION_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    conversations: [
      {
        ...conversation,
        messages: [
          ...conversation.messages,
          { ...conversation.messages[0], conversationId: "other" },
          { ...conversation.messages[0], status: "streaming" }
        ]
      },
      { id: "broken-conversation" }
    ]
  });
  storage.setItem(conversationStorageKey(USER), raw);

  expect(readConversationStore(storage, USER)).toEqual({
    status: "partial",
    conversations: [conversation],
    raw,
    issues: {
      invalidConversations: 1,
      invalidMessages: 2,
      truncatedConversations: false,
      truncatedMessages: false
    }
  });
  expect(storage.getItem(conversationStorageKey(USER))).toBe(raw);
});

test("reports read-time conversation and message caps as partial", () => {
  const storage = new MemoryStorage();
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  const conversations = Array.from({ length: M1_MAX_STORED_CONVERSATIONS + 1 }, (_, index) =>
    recordAt(`conversation-${index}`, new Date(base + index * 60_000).toISOString())
  );
  const newest = conversations[conversations.length - 1] as ConversationRecord;
  const messages = messagesFor(newest, M1_MAX_STORED_MESSAGES + 10);
  conversations[conversations.length - 1] = { ...newest, messages };

  storage.setItem(
    conversationStorageKey(USER),
    JSON.stringify({
      version: M1_CONVERSATION_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      conversations
    })
  );

  const read = readConversationStore(storage, USER);
  expect(read.status).toBe("partial");
  if (read.status !== "partial") throw new Error("expected partial hydration");
  expect(read.conversations).toHaveLength(M1_MAX_STORED_CONVERSATIONS);
  expect(read.conversations[0]?.id).toBe(newest.id);
  expect(read.conversations[0]?.messages).toHaveLength(M1_MAX_STORED_MESSAGES);
  expect(read.conversations[0]?.messages[0]?.text).toBe("message 10");
  expect(read.issues).toEqual({
    invalidConversations: 0,
    invalidMessages: 0,
    truncatedConversations: true,
    truncatedMessages: true
  });
});

test("keeps the most recently active conversation when capping writes", () => {
  const storage = new MemoryStorage();
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  const conversations = Array.from({ length: M1_MAX_STORED_CONVERSATIONS + 1 }, (_, index) =>
    recordAt(`conversation-${index}`, new Date(base + index * 60_000).toISOString())
  );
  const updated = conversations[0] as ConversationRecord;
  conversations[0] = {
    ...updated,
    messages: [
      ...updated.messages,
      {
        id: "updated-message",
        conversationId: updated.id,
        role: "user",
        text: "updated older conversation",
        createdAt: "2026-11-28T12:00:00.000Z",
        deviceId: "device",
        status: "complete"
      }
    ]
  };

  const result = writeConversations(storage, USER, conversations);
  expect(result).toEqual({
    saved: true,
    truncated: true,
    truncatedConversations: true,
    truncatedMessages: false
  });

  const read = readConversationStore(storage, USER);
  expect(read.status).toBe("ok");
  expect(read.conversations[0]?.id).toBe(updated.id);
  expect(read.conversations[0]?.messages.at(-1)?.text).toBe("updated older conversation");
  expect(read.conversations.some((conversation) => conversation.id === "conversation-1")).toBe(
    false
  );
});

test("reports unavailable and full storage without claiming a save", () => {
  expect(readConversationStore(null, USER)).toEqual({ status: "unavailable", conversations: [] });
  expect(writeConversations(null, USER, [])).toEqual({
    saved: false,
    truncated: false,
    truncatedConversations: false,
    truncatedMessages: false
  });

  const full = new MemoryStorage();
  full.failWrites = true;

  expect(writeConversations(full, USER, [conversationWith("hello")])).toEqual({
    saved: false,
    truncated: false,
    truncatedConversations: false,
    truncatedMessages: false
  });
});

test("scopes documents to an account and never reads another account's history", () => {
  const storage = new MemoryStorage();
  const accountA = conversationWith("account-a-secret");
  const accountB = conversationWith("account-b-secret");

  expect(writeConversations(storage, "user-a", [accountA]).saved).toBe(true);
  expect(writeConversations(storage, "user-b", [accountB]).saved).toBe(true);

  const readA = readConversationStore(storage, "user-a");
  const readB = readConversationStore(storage, "user-b");
  expect(readA.conversations[0]?.title).toContain("account-a-secret");
  expect(readA.conversations[0]?.title).not.toContain("account-b-secret");
  expect(readB.conversations[0]?.title).toContain("account-b-secret");
  expect(readB.conversations[0]?.title).not.toContain("account-a-secret");
  expect(readConversationStore(storage, "user-c")).toEqual({
    status: "empty",
    conversations: []
  });

  clearConversationStore(storage, "user-a");
  expect(readConversationStore(storage, "user-a")).toEqual({
    status: "empty",
    conversations: []
  });
  expect(readConversationStore(storage, "user-b").conversations[0]?.title).toContain(
    "account-b-secret"
  );
});

test("ignores the unscoped pre-account document", () => {
  const storage = new MemoryStorage();
  storage.setItem(
    "cottage.m1.conversations",
    JSON.stringify({
      version: M1_CONVERSATION_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      conversations: [conversationWith("pre-account-secret")]
    })
  );

  expect(readConversationStore(storage, "user-a")).toEqual({
    status: "empty",
    conversations: []
  });
});

test("keeps branch provenance through a document round trip", () => {
  const storage = new MemoryStorage();
  const base = conversationWith("hello");
  const [first] = base.messages;
  if (first === undefined) throw new Error("expected a message");
  const branched: ConversationRecord = {
    ...base,
    forkedFromConversationId: "origin-conversation",
    forkedFromMessageId: first.id
  };

  expect(writeConversations(storage, USER, [branched]).saved).toBe(true);
  expect(readConversationStore(storage, USER)).toEqual({
    status: "ok",
    conversations: [branched]
  });
});

test("a conversation that is not a branch reads back without provenance keys", () => {
  const storage = new MemoryStorage();
  const plain = conversationWith("hello");

  expect(writeConversations(storage, USER, [plain]).saved).toBe(true);

  const read = readConversationStore(storage, USER);
  expect(read.status).toBe("ok");
  const [record] = read.conversations;
  expect(record).not.toHaveProperty("forkedFromConversationId");
  expect(record).not.toHaveProperty("forkedFromMessageId");
  expect(record).toEqual(plain);
});

test("keeps synced photo attachments through a document round trip", () => {
  const storage = new MemoryStorage();
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const base = conversationWith("What is this?");
  const withPhoto: ConversationRecord = {
    ...base,
    messages: [{ ...base.messages[0]!, attachments: [attachment] }]
  };

  expect(writeConversations(storage, USER, [withPhoto]).saved).toBe(true);
  expect(readConversationStore(storage, USER)).toEqual({
    status: "ok",
    conversations: [withPhoto]
  });
});
