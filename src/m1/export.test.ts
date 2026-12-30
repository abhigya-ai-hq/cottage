import { describe, expect, test } from "bun:test";
import type { ConversationRecord } from "./conversationStore";
import {
  ACCOUNT_EXPORT_KIND,
  CONVERSATIONS_EXPORT_KIND,
  EXPORT_MAX_BYTES,
  EXPORT_SCHEMA_VERSION,
  accountDataExport,
  accountFileName,
  conversationFileName,
  conversationMarkdown,
  conversationMarkdownFile,
  conversationSlug,
  conversationsArchive,
  conversationsFileName,
  exportByteLength,
  exportDate,
  exportText
} from "./export";

const NOW = new Date(2026, 11, 1, 15, 30);

/**
 * A value that must never reach a file. It is put in local storage before an
 * export is written: the trust pin is browser-profile state shared across
 * accounts and router hosts, so it does not belong in an account archive.
 */
const TRUST_PIN = "b".repeat(64);

/**
 * Values that must never reach a file. They are attached to the records as
 * extra fields on purpose: a serializer that spreads a row instead of naming
 * its fields would copy them, and that is the regression this suite exists for.
 */
const KEY_MATERIAL = {
  accountSecret: "ACCOUNT-SECRET-SENTINEL-0123456789",
  recoveryKey: "RECOVERY-KEY-SENTINEL-ABCDEFGHIJ",
  sessionToken: "SESSION-TOKEN-SENTINEL-KLMNOPQRST",
  keyMaterial: "KEY-MATERIAL-SENTINEL-UVWXYZ0123"
} as const;

function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  createdAt: string
): ConversationRecord["messages"][number] {
  return {
    id,
    conversationId: "chat-renewal",
    role,
    text,
    createdAt,
    deviceId: "device-1",
    status: "complete",
    ...KEY_MATERIAL
  } as unknown as ConversationRecord["messages"][number];
}

function record(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: "chat-renewal",
    title: "Pilot renewal terms",
    model: "gpt-oss-120b",
    createdAt: "2026-11-30T09:12:00.000Z",
    messages: [
      message("m2", "assistant", "The notice period is 30 days.", "2026-11-30T09:14:00.000Z"),
      message("m1", "user", "Draft the renewal terms.", "2026-11-30T09:13:00.000Z")
    ],
    ...KEY_MATERIAL,
    ...overrides
  } as unknown as ConversationRecord;
}

function secretsIn(value: string): string[] {
  return Object.values(KEY_MATERIAL).filter((secret) => value.includes(secret));
}

describe("filenames", () => {
  test("use the local calendar date, not the UTC one", () => {
    // 23:30 local on 1 December is already 2 December in UTC east of
    // Greenwich and still 1 December west of it. The local day is the day the
    // person reading the file expects.
    expect(exportDate(new Date(2026, 11, 1, 23, 30))).toBe("2026-12-01");
    expect(exportDate(new Date(2026, 0, 9, 0, 5))).toBe("2026-01-09");
  });

  test("slug a title into something a filesystem accepts", () => {
    expect(conversationSlug("Pilot renewal terms")).toBe("pilot-renewal-terms");
    expect(conversationSlug("Café notes — 2026")).toBe("cafe-notes-2026");
    expect(conversationSlug("   ")).toBe("conversation");
    expect(conversationSlug("???")).toBe("conversation");

    const long = conversationSlug("word ".repeat(40));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("-")).toBe(false);
  });

  test("name each file from the contract", () => {
    expect(conversationFileName(record(), NOW)).toBe("cottage-pilot-renewal-terms-2026-12-01.md");
    expect(conversationsFileName(NOW)).toBe("cottage-conversations-2026-12-01.json");
    expect(accountFileName(NOW)).toBe("cottage-export-2026-12-01.json");
  });
});

describe("conversation markdown", () => {
  test("keeps the role, time, and text of every message, oldest first", () => {
    const markdown = conversationMarkdown(record(), NOW);

    expect(markdown).toContain("# Pilot renewal terms");
    expect(markdown).toContain("- Model: gpt-oss-120b");
    expect(markdown).toContain("- Messages: 2");

    // The fixture stores the assistant reply first; the export orders by time.
    const user = markdown.indexOf("## You · 2026-11-30T09:13:00.000Z");
    const assistant = markdown.indexOf("## Assistant · 2026-11-30T09:14:00.000Z");
    expect(user).toBeGreaterThan(-1);
    expect(assistant).toBeGreaterThan(user);
    expect(markdown).toContain("Draft the renewal terms.");
    expect(markdown).toContain("The notice period is 30 days.");
  });

  test("declares that the file is plain text", () => {
    expect(conversationMarkdown(record(), NOW)).toContain(
      "This file is plain text: anyone who opens it can read the whole conversation."
    );
  });

  test("survives a title with a newline and no messages", () => {
    const markdown = conversationMarkdown(record({ title: "Two\nlines", messages: [] }), NOW);
    expect(markdown.split("\n")[0]).toBe("# Two lines");
    expect(markdown).toContain("- Messages: 0");
  });

  test("writes one branch of an edited conversation, not every sibling", () => {
    const originalPrompt = message("m1", "user", "Original prompt", "2026-11-30T09:13:00.000Z");
    const originalReply = message("m2", "assistant", "Original answer", "2026-11-30T09:14:00.000Z");
    const editedPrompt = {
      ...message("m3", "user", "Edited prompt", "2026-11-30T09:15:00.000Z"),
      branchAt: "2026-11-30T09:15:00.000Z"
    };
    // A reply hangs off the turn it answers, so the two directions stay apart.
    const editedReply = {
      ...message("m4", "assistant", "Edited answer", "2026-11-30T09:16:00.000Z"),
      parentId: "m3"
    };
    const branched = record({
      messages: [originalPrompt, { ...originalReply, parentId: "m1" }, editedPrompt, editedReply]
    });

    // The file carries the path a reload shows (the newest branch), so the two
    // directions never appear woven into one conversation.
    const markdown = conversationMarkdown(branched, NOW);
    expect(markdown).toContain("Edited prompt");
    expect(markdown).toContain("Edited answer");
    expect(markdown).not.toContain("Original prompt");
    expect(markdown).not.toContain("Original answer");
    expect(markdown).toContain("- Messages: 2");
  });

  test("keeps a very long conversation whole", () => {
    const messages = Array.from({ length: 2_000 }, (_, index) =>
      message(
        `m${index}`,
        index % 2 === 0 ? "user" : "assistant",
        `Turn ${index} of a long history.`,
        new Date(Date.UTC(2026, 10, 30, 9, 0, 0, index)).toISOString()
      )
    );
    const file = conversationMarkdownFile(record({ messages }), NOW);
    const text = exportText(file);

    expect(text).toContain("Turn 0 of a long history.");
    expect(text).toContain("Turn 1999 of a long history.");
    expect(text.match(/^## /gm)).toHaveLength(2_000);
    expect(exportByteLength(file)).toBeGreaterThan(50_000);
    // Chunks, not one concatenated string, so a Blob never needs a second copy.
    expect(file.parts.length).toBeGreaterThan(10);
    expect(exportText({ ...file, parts: file.parts })).toBe(text);
  });

  test("never carries key material", () => {
    const file = conversationMarkdownFile(record(), NOW);
    const text = exportText(file);

    expect(secretsIn(text)).toEqual([]);
    expect(file.fileName).toBe("cottage-pilot-renewal-terms-2026-12-01.md");
    expect(file.mime).toContain("text/markdown");
  });
});

describe("conversation archive", () => {
  test("is a versioned envelope with one entry per conversation", () => {
    const archive = JSON.parse(conversationsArchive([record()], NOW));

    expect(archive.schemaVersion).toBe(EXPORT_SCHEMA_VERSION);
    expect(archive.kind).toBe(CONVERSATIONS_EXPORT_KIND);
    expect(archive.plaintext).toBe(true);
    expect(archive.exportedAt).toBe(NOW.toISOString());
    expect(archive.conversationCount).toBe(1);
    expect(archive.conversations).toHaveLength(1);
  });

  test("serializes the same single branch the markdown carries", () => {
    const branched = record({
      messages: [
        message("m1", "user", "Original prompt", "2026-11-30T09:13:00.000Z"),
        {
          ...message("m2", "assistant", "Original answer", "2026-11-30T09:14:00.000Z"),
          parentId: "m1"
        },
        {
          ...message("m3", "user", "Edited prompt", "2026-11-30T09:15:00.000Z"),
          branchAt: "2026-11-30T09:15:00.000Z"
        },
        {
          ...message("m4", "assistant", "Edited answer", "2026-11-30T09:16:00.000Z"),
          parentId: "m3"
        }
      ]
    });

    const archive = JSON.parse(conversationsArchive([branched], NOW));
    expect(archive.conversations[0].messages.map((entry: { text: string }) => entry.text)).toEqual([
      "Edited prompt",
      "Edited answer"
    ]);
  });

  test("writes exactly the fields an export is allowed to carry", () => {
    const archive = JSON.parse(conversationsArchive([record()], NOW));
    const [conversation] = archive.conversations;

    // An exact key set, not a subset: a new field on the record cannot leak
    // into an export without this test failing first.
    expect(Object.keys(archive).sort()).toEqual([
      "conversationCount",
      "conversations",
      "exportedAt",
      "kind",
      "plaintext",
      "schemaVersion"
    ]);
    expect(Object.keys(conversation).sort()).toEqual([
      "createdAt",
      "forkedFromConversationId",
      "forkedFromMessageId",
      "id",
      "messages",
      "model",
      "title"
    ]);
    expect(Object.keys(conversation.messages[0]).sort()).toEqual(["createdAt", "role", "text"]);
  });

  test("carries branch provenance and names null for a chat that is not a branch", () => {
    const branched = record({
      forkedFromConversationId: "chat-origin",
      forkedFromMessageId: "m1"
    });
    const archive = JSON.parse(conversationsArchive([branched, record({ id: "chat-2" })], NOW));

    expect(archive.conversations[0]).toMatchObject({
      forkedFromConversationId: "chat-origin",
      forkedFromMessageId: "m1"
    });
    expect(archive.conversations[1].forkedFromConversationId).toBeNull();
    expect(archive.conversations[1].forkedFromMessageId).toBeNull();
  });

  test("never carries key material", () => {
    const archive = conversationsArchive([record(), record({ id: "chat-2" })], NOW);
    expect(secretsIn(archive)).toEqual([]);
    expect(archive).not.toContain("device-1");
  });

  test("is empty but valid for an account with no conversations", () => {
    const archive = JSON.parse(conversationsArchive([], NOW));
    expect(archive.conversations).toEqual([]);
    expect(archive.conversationCount).toBe(0);
  });

  test("stays valid JSON when it is built from chunks", () => {
    const records = Array.from({ length: 30 }, (_, index) =>
      record({ id: `chat-${index}`, title: `Conversation ${index}`, messages: [] })
    );
    const archive = JSON.parse(conversationsArchive(records, NOW));
    expect(archive.conversations).toHaveLength(30);
    expect(archive.conversations[29].title).toBe("Conversation 29");
  });
});

describe("account data", () => {
  const input = {
    email: "person@example.test",
    signedIn: true,
    authMode: "native" as const,
    historyMode: "synced" as const,
    theme: "system" as const,
    textSize: "larger" as const,
    instructions: { kind: "custom" as const, text: "Answer in French." },
    conversations: [record()]
  };

  test("carries the account, preferences, and conversations", () => {
    const data = JSON.parse(accountDataExport(input, NOW));

    expect(data.schemaVersion).toBe(EXPORT_SCHEMA_VERSION);
    expect(data.kind).toBe(ACCOUNT_EXPORT_KIND);
    expect(data.plaintext).toBe(true);
    expect(data.account).toEqual({
      email: "person@example.test",
      signedIn: true,
      authMode: "native",
      historyMode: "synced"
    });
    expect(data.preferences.theme).toBe("system");
    // The display step is browser-profile state like the instructions, so the
    // archive carries the value rather than implying it syncs.
    expect(data.preferences.textSize).toBe("larger");
    expect(data.preferences.instructions).toEqual({
      kind: "custom",
      text: "Answer in French.",
      scope: "this browser profile"
    });
    expect(data.conversations).toHaveLength(1);
  });

  test("takes signed-in state from the caller, not from the address", () => {
    const native = JSON.parse(accountDataExport({ ...input, email: null, signedIn: true }, NOW));
    expect(native.account).toEqual({
      email: null,
      signedIn: true,
      authMode: "native",
      historyMode: "synced"
    });
  });

  test("writes exactly the fields an export is allowed to carry", () => {
    const data = JSON.parse(accountDataExport(input, NOW));

    // No `trustPin`: the pinned code digest is browser-profile state shared
    // across accounts and router hosts, and it is not this archive's to carry.
    expect(Object.keys(data).sort()).toEqual([
      "account",
      "conversations",
      "exportedAt",
      "kind",
      "plaintext",
      "preferences",
      "schemaVersion"
    ]);
    expect(Object.keys(data.account).sort()).toEqual([
      "authMode",
      "email",
      "historyMode",
      "signedIn"
    ]);
    expect(Object.keys(data.preferences).sort()).toEqual(["instructions", "textSize", "theme"]);
  });

  test("says so instead of inventing conversations it could not read", () => {
    const data = JSON.parse(accountDataExport({ ...input, conversations: null }, NOW));
    expect(data.conversations).toBeNull();
  });

  test("records a default instruction as absent, not empty", () => {
    const data = JSON.parse(
      accountDataExport({ ...input, instructions: { kind: "default" } }, NOW)
    );
    expect(data.preferences.instructions).toEqual({
      kind: "default",
      scope: "this browser profile"
    });
  });

  test("never carries the trust pin", () => {
    const serialized = accountDataExport(input, NOW);

    expect(serialized).not.toContain(TRUST_PIN);
    expect(serialized).not.toContain("trustPin");
    expect(serialized).not.toContain("codeDigest");
    expect(JSON.parse(serialized)).not.toHaveProperty("trustPin");
  });

  test("never carries key material", () => {
    const serialized = accountDataExport(input, NOW);
    expect(secretsIn(serialized)).toEqual([]);
    // Field names are a second signal: a spread would bring the key along even
    // if this fixture's values changed.
    expect(serialized).not.toContain("accountSecret");
    expect(serialized).not.toContain("recoveryKey");
    expect(serialized).not.toContain("sessionToken");
    expect(serialized).not.toContain("keyMaterial");
    expect(serialized).not.toContain("device-1");
  });
});

describe("size", () => {
  test("counts UTF-8 bytes without encoding the file", () => {
    const file = { fileName: "x.json", mime: "application/json", parts: ["a", "é", "😀"] };
    expect(exportByteLength(file)).toBe(1 + 2 + 4);
  });

  test("is well under the ceiling for a realistic history", () => {
    const records = Array.from({ length: 200 }, (_, index) =>
      record({ id: `chat-${index}`, title: `Conversation ${index}` })
    );
    expect(
      exportByteLength({
        fileName: "x.json",
        mime: "application/json",
        parts: [conversationsArchive(records, NOW)]
      })
    ).toBeLessThan(EXPORT_MAX_BYTES);
  });
});
