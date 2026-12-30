import { expect, test } from "bun:test";
import { NonEmptyTrimmedString, createId, createRandomBytes, nullOr } from "@evolu/common";
import { ensureSqliteSchema, evoluSchemaToSqliteSchema } from "@evolu/common/local-first";
import { parseMessageAttachments, serialiseMessageAttachments } from "./attachments";
import { parseMessageThinking } from "./messageThinking";
import { M1_PHOTO_MAX_BYTES } from "./photos";
import {
  ToolCallStatus,
  buildConversationRecords,
  buildMemories,
  buildProjects,
  conversationRowToRecord,
  m1EvoluSchema,
  memoryRowToRecord,
  memoryRowValues,
  messageRowToMessage,
  messageRowValues,
  messageAttachmentRowValues,
  normaliseMemoryText,
  projectRowValues,
  type ConversationRow,
  type MemoryRow,
  type MessageRow,
  type ProjectRow
} from "./evoluSchema";
import { MEMORY_TEXT_MAX } from "./memory/types";
import type { Message } from "./session";

const CONVERSATION_ID = "conversation-1";
const NOW = "2026-11-28T12:00:00.000Z";

function conversationRow(overrides: Record<string, unknown> = {}): ConversationRow {
  return {
    id: CONVERSATION_ID,
    title: "First prompt",
    model: "gpt-oss-120b",
    startedAt: NOW,
    createdAt: NOW,
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner",
    ...overrides
  } as unknown as ConversationRow;
}

function storedMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: createId({ randomBytes: createRandomBytes() }),
    conversationId: createId({ randomBytes: createRandomBytes() }),
    role: "user",
    text: "hello",
    createdAt: NOW,
    deviceId: "device-a",
    status: "complete",
    ...overrides
  };
}

function messageRow(overrides: Record<string, unknown> = {}): MessageRow {
  return {
    id: "message-1",
    conversationId: CONVERSATION_ID,
    role: "user",
    text: "hello",
    deviceId: "device-a",
    sentAt: NOW,
    createdAt: NOW,
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner",
    ...overrides
  } as unknown as MessageRow;
}

test("maps conversation and both message roles into the UI shapes", () => {
  const conversation = conversationRowToRecord(conversationRow());
  expect(conversation).toEqual({
    id: CONVERSATION_ID,
    title: "First prompt",
    model: "gpt-oss-120b",
    createdAt: NOW,
    pinnedAt: null,
    archivedAt: null,
    projectId: null
  });

  const user = messageRowToMessage(messageRow({ role: "user", text: "question" }));
  const assistant = messageRowToMessage(
    messageRow({
      id: "message-2",
      role: "assistant",
      text: "answer",
      deviceId: "device-b",
      sentAt: "2026-11-28T12:00:01.000Z"
    })
  );

  expect(user).toEqual({
    id: "message-1",
    conversationId: CONVERSATION_ID,
    role: "user",
    text: "question",
    createdAt: NOW,
    deviceId: "device-a",
    status: "complete"
  });
  expect(assistant?.role).toBe("assistant");
  expect(assistant?.text).toBe("answer");
  expect(assistant?.deviceId).toBe("device-b");
});

test("orders messages by sentAt with deterministic tie-breakers", () => {
  const records = buildConversationRecords(
    [conversationRow()],
    [
      messageRow({ id: "message-b", sentAt: "2026-11-28T12:00:02.000Z", text: "second" }),
      messageRow({ id: "message-a", sentAt: "2026-11-28T12:00:01.000Z", text: "first" }),
      messageRow({
        id: "message-c",
        sentAt: "2026-11-28T12:00:02.000Z",
        deviceId: "device-0",
        text: "same-time-first-device"
      })
    ]
  );

  expect(records).toHaveLength(1);
  expect(records[0]?.messages.map((message) => message.text)).toEqual([
    "first",
    "same-time-first-device",
    "second"
  ]);
});

test("filters deleted conversations and messages in JS", () => {
  const records = buildConversationRecords(
    [
      conversationRow(),
      conversationRow({ id: "deleted-conversation", isDeleted: 1 }),
      conversationRow({ id: "deleted-null", isDeleted: null })
    ],
    [
      messageRow(),
      messageRow({ id: "deleted-message", isDeleted: 1 }),
      messageRow({ id: "orphan", conversationId: "missing-conversation" }),
      messageRow({ id: "empty-text", text: "" }),
      messageRow({ id: "invalid-role", role: "system" as MessageRow["role"] })
    ]
  );

  expect(records.map((record) => record.id)).toEqual([CONVERSATION_ID]);
  expect(records[0]?.messages.map((message) => message.id)).toEqual(["message-1"]);
});

test("maps title, model, and text without leaking system columns", () => {
  const records = buildConversationRecords(
    [
      conversationRow({
        title: "A title",
        model: "model-x",
        startedAt: "2026-11-28T11:00:00.000Z"
      })
    ],
    [messageRow({ text: "Only the text" })]
  );

  expect(records[0]).toMatchObject({
    title: "A title",
    model: "model-x",
    createdAt: "2026-11-28T11:00:00.000Z"
  });
  expect(records[0]?.messages[0]?.text).toBe("Only the text");
});

test("maps a pin time and treats an absent or null one as unpinned", () => {
  expect(
    conversationRowToRecord(conversationRow({ pinnedAt: "2026-11-30T10:00:00.000Z" }))?.pinnedAt
  ).toBe("2026-11-30T10:00:00.000Z");
  expect(conversationRowToRecord(conversationRow({ pinnedAt: null }))?.pinnedAt).toBeNull();
  expect(conversationRowToRecord(conversationRow({ pinnedAt: undefined }))?.pinnedAt).toBeNull();
});

test("maps an archive time and treats an absent or null one as live", () => {
  expect(
    conversationRowToRecord(conversationRow({ archivedAt: "2026-11-30T10:00:00.000Z" }))?.archivedAt
  ).toBe("2026-11-30T10:00:00.000Z");
  expect(conversationRowToRecord(conversationRow({ archivedAt: null }))?.archivedAt).toBeNull();
  expect(
    conversationRowToRecord(conversationRow({ archivedAt: undefined }))?.archivedAt
  ).toBeNull();
});

test("maps a project id and treats an absent or null one as ungrouped", () => {
  expect(conversationRowToRecord(conversationRow({ projectId: "project-1" }))?.projectId).toBe(
    "project-1"
  );
  expect(conversationRowToRecord(conversationRow({ projectId: null }))?.projectId).toBeNull();
  expect(conversationRowToRecord(conversationRow({ projectId: undefined }))?.projectId).toBeNull();
  expect(conversationRowToRecord(conversationRow({ projectId: "" }))?.projectId).toBeNull();
});

function projectRow(overrides: Record<string, unknown> = {}): ProjectRow {
  return {
    id: "project-1",
    name: "Pilot",
    createdAt: NOW,
    instructions: null,
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner",
    ...overrides
  } as unknown as ProjectRow;
}

test("builds projects newest first and drops deleted or nameless rows", () => {
  const projects = buildProjects([
    projectRow({ id: "older", name: "Older", createdAt: "2026-11-20T10:00:00.000Z" }),
    projectRow({ id: "newest", name: "Newest", createdAt: "2026-11-30T10:00:00.000Z" }),
    projectRow({ id: "deleted", isDeleted: 1 }),
    projectRow({ id: "nameless", name: "" }),
    projectRow({ id: "middle", name: "Middle", createdAt: "2026-11-25T10:00:00.000Z" })
  ]);

  expect(projects.map((project) => project.id)).toEqual(["newest", "middle", "older"]);
  expect(projects[0]).toEqual({
    id: "newest",
    name: "Newest",
    createdAt: "2026-11-30T10:00:00.000Z",
    instructions: null
  });
});

test("projects created in the same millisecond have a stable order", () => {
  const projects = buildProjects([
    projectRow({ id: "b" }),
    projectRow({ id: "a" }),
    projectRow({ id: "c" })
  ]);

  expect(projects.map((project) => project.id)).toEqual(["a", "b", "c"]);
});

test("the project table stores the id it is given and refuses a blank name", () => {
  const id = createId({ randomBytes: createRandomBytes() });
  const values = projectRowValues({ id, name: "Pilot" });
  expect(String(values.id)).toBe(id);
  expect(String(values.name)).toBe("Pilot");
  // A project is born without context; the first set writes the column alone.
  expect(values.instructions).toBeNull();
  expect(() => projectRowValues({ id, name: "   " })).toThrow();
  expect(() => projectRowValues({ id: "not-an-id", name: "Pilot" })).toThrow();
});

test("project instructions map from the column, and a row without one reads null", () => {
  const [withText] = buildProjects([projectRow({ instructions: "Answer in French." })]);
  expect(withText?.instructions).toBe("Answer in French.");

  // NULL is what every row written before the column existed reads, and what
  // a cleared project stores, so both mean "no instructions" rather than a
  // missing field every caller has to guard against.
  expect(buildProjects([projectRow({ instructions: null })])[0]?.instructions).toBeNull();
  expect(buildProjects([projectRow({ instructions: undefined })])[0]?.instructions).toBeNull();
  expect(buildProjects([projectRow({ instructions: "" })])[0]?.instructions).toBeNull();
});

/**
 * Runs Evolu's own schema upgrade against an older database and returns the SQL
 * it emitted. This is the compatibility claim, not a mock: the same
 * `ensureSqliteSchema` the app runs at startup decides what happens to a
 * database written by a previous build.
 *
 * A table omitted from `previous` did not exist in that build, so Evolu has to
 * create it. Every column omitted from `previous.conversation` or
 * `previous.message` has to be added. `toolCall: null` means the build under
 * comparison predates the tool-call table; omitted means it already had one, so
 * the tests that predate that table keep describing a database that has it.
 */
function upgradeStatements(
  previous: {
    conversation?: Record<string, unknown>;
    message?: Record<string, unknown>;
    device?: Record<string, unknown>;
    project?: Record<string, unknown>;
    toolCall?: Record<string, unknown> | null;
    memory?: Record<string, unknown> | null;
    messageAttachment?: Record<string, unknown> | null;
  },
  /**
   * The schema the build under test runs. Defaults to this build's; a test
   * that simulates an older build passes that build's schema instead.
   */
  current: typeof m1EvoluSchema = m1EvoluSchema
): {
  alters: string[];
  statements: string[];
  /** All statements, whitespace collapsed, for substring assertions. */
  sql: string;
} {
  const statements: string[] = [];
  const sqlite = {
    exec(query: { readonly sql: string }) {
      statements.push(query.sql);
      return { rows: [] };
    }
  } as unknown as Parameters<typeof ensureSqliteSchema>[0]["sqlite"];

  const toolCall = previous.toolCall === undefined ? current.toolCall : previous.toolCall;
  const memory = previous.memory === undefined ? current.memory : previous.memory;
  const messageAttachment =
    previous.messageAttachment === undefined
      ? current.messageAttachment
      : previous.messageAttachment;
  const previousSchema = {
    conversation: previous.conversation ?? current.conversation,
    message: previous.message ?? current.message,
    device: previous.device ?? current.device,
    ...(previous.project === undefined ? {} : { project: previous.project }),
    ...(toolCall === null ? {} : { toolCall }),
    ...(memory === null ? {} : { memory }),
    ...(messageAttachment === null || messageAttachment === undefined ? {} : { messageAttachment })
  };

  ensureSqliteSchema({ sqlite })(
    evoluSchemaToSqliteSchema(current),
    evoluSchemaToSqliteSchema(previousSchema as unknown as typeof m1EvoluSchema)
  );

  return {
    alters: statements.filter((statement) => statement.includes("alter table")),
    statements,
    sql: statements.join("\n").replace(/\s+/g, " ")
  };
}

test("pinnedAt, archivedAt, and projectId are one added column each", () => {
  const { id, title, model, startedAt } = m1EvoluSchema.conversation;
  const { alters, sql } = upgradeStatements({
    conversation: { id, title, model, startedAt },
    project: m1EvoluSchema.project
  });

  // Six columns were added since that build, so exactly six alters: one
  // `alter table ... add column` per column and no other statement shape.
  expect(alters).toHaveLength(6);
  expect(alters.join("\n")).toContain('add column "pinnedAt" any');
  expect(alters.join("\n")).toContain('add column "archivedAt" any');
  expect(alters.join("\n")).toContain('add column "projectId" any');
  expect(alters.join("\n")).toContain('add column "forkedFromConversationId" any');
  expect(alters.join("\n")).toContain('add column "forkedFromMessageId" any');
  expect(alters.join("\n")).toContain('add column "executionDeviceId" any');
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
});

test("a client that already has pinnedAt gains one add column per newer column", () => {
  const { id, title, model, startedAt, pinnedAt } = m1EvoluSchema.conversation;
  const { alters, sql } = upgradeStatements({
    conversation: { id, title, model, startedAt, pinnedAt },
    project: m1EvoluSchema.project
  });

  // archivedAt shipped in B9, projectId in B8, the two branch-provenance
  // columns after it, and the execution-device column after those: one
  // nullable column each, and no stored row is rewritten or dropped.
  expect(alters).toHaveLength(5);
  expect(alters.join("\n")).toContain('add column "archivedAt" any');
  expect(alters.join("\n")).toContain('add column "projectId" any');
  expect(alters.join("\n")).toContain('add column "forkedFromConversationId" any');
  expect(alters.join("\n")).toContain('add column "forkedFromMessageId" any');
  expect(alters.join("\n")).toContain('add column "executionDeviceId" any');
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
});

test("projectId is one added column and a project table, with nothing destructive", () => {
  const { id, title, model, startedAt, pinnedAt, archivedAt } = m1EvoluSchema.conversation;
  const { alters, statements, sql } = upgradeStatements({
    conversation: { id, title, model, startedAt, pinnedAt, archivedAt }
  });

  // One `alter table` per new column: the project id, the two provenance
  // columns, and the execution-device column, so exactly four alters.
  expect(alters).toHaveLength(4);
  expect(alters.join("\n")).toContain('add column "projectId" any');
  expect(alters.join("\n")).toContain('add column "forkedFromConversationId" any');
  expect(alters.join("\n")).toContain('add column "forkedFromMessageId" any');
  expect(alters.join("\n")).toContain('add column "executionDeviceId" any');
  // Nullable is the whole point: `not null` would make existing rows invalid
  // instead of ungrouped, so assert the absence rather than just the name.
  expect(alters.join("\n")).not.toMatch(/not null/i);

  // The conversation table is only ever extended, never rebuilt.
  const conversationStatements = statements.filter((statement) =>
    statement.includes('"conversation"')
  );
  expect(
    conversationStatements.filter((statement) => statement.includes("alter table"))
  ).toHaveLength(4);
  expect(sql).toContain('create table "project"');

  // No drops, no rewrites: rows written by the previous build keep their data
  // and read NULL for the new column, which is "ungrouped".
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("a database that already has every column and table is left alone", () => {
  const { alters, sql } = upgradeStatements({
    conversation: m1EvoluSchema.conversation,
    project: m1EvoluSchema.project
  });

  expect(alters).toEqual([]);
  expect(sql).not.toContain("create table");
  expect(sql).not.toContain("drop");
});

test("project.instructions is one nullable added column and nothing else", () => {
  const { id, name } = m1EvoluSchema.project;
  // The project table exactly as the previous build shipped it.
  const { alters, statements, sql } = upgradeStatements({ project: { id, name } });

  // One `alter table ... add column` for the one new column, and no other
  // statement shape. `any` is the same column type every other text column has.
  expect(alters).toHaveLength(1);
  expect(alters[0]).toContain('alter table "project"');
  expect(alters[0]).toContain('add column "instructions" any');
  // Nullable is the whole point: every project created before this build reads
  // NULL, which means "no instructions", instead of becoming invalid.
  expect(alters[0]).not.toMatch(/not null/i);

  // The project table is extended, never rebuilt.
  const projectStatements = statements.filter((statement) => statement.includes('"project"'));
  expect(projectStatements.filter((statement) => statement.includes("alter table"))).toHaveLength(
    1
  );
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("message.attachments is one nullable added column and nothing else", () => {
  const { id, conversationId, role, text, deviceId, sentAt, parentId, branchAt, thinking } =
    m1EvoluSchema.message;
  const { alters, statements, sql } = upgradeStatements({
    message: { id, conversationId, role, text, deviceId, sentAt, parentId, branchAt, thinking }
  });

  // One `alter table ... add column` for the one new column, and no other
  // statement shape. `any` is the same column type `pinnedAt` gets.
  expect(alters).toHaveLength(1);
  expect(alters[0]).toContain('alter table "message"');
  expect(alters[0]).toContain('add column "attachments" any');
  // Nullable is the whole point: every row written before this build reads
  // NULL, which means "no images", instead of becoming invalid.
  expect(alters[0]).not.toMatch(/not null/i);

  // The message table is extended, never rebuilt.
  const messageStatements = statements.filter((statement) => statement.includes('"message"'));
  expect(messageStatements.filter((statement) => statement.includes("alter table"))).toHaveLength(
    1
  );
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("a nullable text column would emit no ALTER statement", () => {
  const { alters } = upgradeStatements({
    message: { ...m1EvoluSchema.message, text: nullOr(NonEmptyTrimmedString) }
  });

  // The reason `messageRowValues` still requires text is the reader and the
  // missing send half, not a migration: Evolu stores every column as `any`, so
  // the nullability lives only in the TypeScript type.
  expect(alters).toEqual([]);
});

test("parentId and branchAt are one nullable added column each", () => {
  const { id, conversationId, role, text, deviceId, sentAt, attachments, thinking } =
    m1EvoluSchema.message;
  const { alters, statements, sql } = upgradeStatements({
    // The message table exactly as the previous build shipped it.
    message: { id, conversationId, role, text, deviceId, sentAt, attachments, thinking }
  });

  expect(alters).toHaveLength(2);
  expect(alters.join("\n")).toContain('add column "parentId" any');
  expect(alters.join("\n")).toContain('add column "branchAt" any');
  expect(alters.every((statement) => statement.includes('"message"'))).toBe(true);
  // Nullable is the whole point: every row written before these columns
  // existed reads NULL, which the transcript reads as "linear", instead of
  // becoming invalid.
  expect(alters.join("\n")).not.toMatch(/not null/i);

  // One statement per column on the message table, and nothing else.
  const messageStatements = statements.filter((statement) => statement.includes('"message"'));
  expect(messageStatements.filter((statement) => statement.includes("alter table"))).toHaveLength(
    2
  );
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("the messageAttachment table is created whole on a database that predates synced photos", () => {
  const { alters, statements, sql } = upgradeStatements({ messageAttachment: null });

  expect(alters).toEqual([]);
  expect(
    statements.filter((statement) => statement.includes('create table "messageAttachment"'))
  ).toHaveLength(1);
  for (const column of ["messageId", "position", "attachment"]) {
    expect(sql).toContain(`"${column}"`);
  }
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("a build that predates branches opens the new database without touching it", () => {
  const { id, conversationId, role, text, deviceId, sentAt, attachments, thinking } =
    m1EvoluSchema.message;
  // The schema of the build before this change: it knows none of these columns.
  const older = {
    ...m1EvoluSchema,
    message: { id, conversationId, role, text, deviceId, sentAt, attachments, thinking }
  } as unknown as typeof m1EvoluSchema;

  const { alters, sql } = upgradeStatements({ message: m1EvoluSchema.message }, older);

  // No ALTER, no DROP, no rewrite: the older build's own schema already
  // describes every column it reads, so startup is a no-op and the transcript
  // it renders is intact. Evolu applies the columns it knows and parks the two
  // it does not in `evolu_message_quarantine` as `QuarantineReason.Schema`,
  // which `readDbChange` still unions into what it sends on, and which the
  // upgraded build applies on its next startup.
  expect(alters).toEqual([]);
  expect(sql).not.toContain("drop");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("a message row written before the column existed maps to a message with no images", () => {
  const message = messageRowToMessage(messageRow());

  expect(message).not.toBeNull();
  expect(message).toEqual({
    id: "message-1",
    conversationId: CONVERSATION_ID,
    role: "user",
    text: "hello",
    createdAt: NOW,
    deviceId: "device-a",
    status: "complete"
  });
  // The key is absent, not `[]`: a row from an older build keeps exactly the
  // shape it always had, so nothing downstream has to learn a new field.
  expect(message !== null && "attachments" in message).toBe(false);
  expect(messageRowToMessage(messageRow({ attachments: null }))).not.toHaveProperty("attachments");
});

test("a stored attachment list round-trips through the message row", () => {
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "A paid invoice.",
    data: "iVBORw0KGgo="
  };
  const raw = serialiseMessageAttachments([attachment]);
  const message = messageRowToMessage(messageRow({ attachments: raw }));

  expect(message?.attachments).toEqual([attachment]);
});

test("a malformed attachments column never costs the message its text", () => {
  const message = messageRowToMessage(messageRow({ attachments: "{not json" }));

  expect(message?.text).toBe("hello");
  expect(message).not.toHaveProperty("attachments");
});

test("a message row is written with null when it has no images", () => {
  const values = messageRowValues(storedMessage());

  expect(values.attachments).toBeNull();
  expect(String(values.text)).toBe("hello");
});

test("a message row with images keeps every photo byte out of the message mutation", () => {
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const values = messageRowValues(storedMessage({ attachments: [attachment] }));

  // The message row is validated on its own, but the photo bytes live in
  // `messageAttachment` rows so a large photo cannot exceed Evolu's mutation
  // budget alongside the message text.
  expect(values.attachments).toBeNull();
});

test("a synced attachment row is validated at the write boundary", () => {
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const message = storedMessage({ attachments: [attachment] });
  const values = messageAttachmentRowValues(message.id, 0, attachment);

  expect(parseMessageAttachments(values.attachment)).toEqual([attachment]);
  // The body has to describe the size, or the row is refused rather than
  // stored as a label that disagrees with its own bytes.
  expect(() => messageAttachmentRowValues(message.id, 0, { ...attachment, size: 9 })).toThrow();
  // The text column is still required: nothing can produce an image-only
  // message yet, and the reader drops a row with no text. Making it nullable
  // would not be a migration — Evolu declares every column `any` — but it
  // belongs with the send half.
  expect(() => messageRowValues({ ...message, text: "   " })).toThrow(
    "An empty message cannot be stored."
  );
});

test("a synced attachment over the per-row photo cap is refused", () => {
  const message = storedMessage();
  const size = M1_PHOTO_MAX_BYTES + 1;
  const attachment = {
    id: "attachment-large",
    type: "image/jpeg" as const,
    name: "large.jpg",
    size,
    description: "",
    data: Buffer.alloc(size, 1).toString("base64")
  };

  expect(() => messageAttachmentRowValues(message.id, 0, attachment)).toThrow(
    "The image attachment is too large to sync."
  );
});

test("synced attachment rows join a message in position order, preferring the legacy column only when absent", () => {
  const first = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "first.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const second = {
    id: "attachment-2",
    type: "image/webp" as const,
    name: "second.webp",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const [record] = buildConversationRecords([conversationRow()], [messageRow()], [
    {
      id: "row-second",
      messageId: "message-1",
      position: 1,
      attachment: serialiseMessageAttachments([second]),
      isDeleted: 0
    },
    {
      id: "row-first",
      messageId: "message-1",
      position: 0,
      attachment: serialiseMessageAttachments([first]),
      isDeleted: 0
    },
    {
      id: "row-deleted",
      messageId: "message-1",
      position: 2,
      attachment: serialiseMessageAttachments([first]),
      isDeleted: 1
    }
  ] as never);

  expect(record?.messages[0]?.attachments).toEqual([first, second]);

  const [legacyOnly] = buildConversationRecords(
    [conversationRow()],
    [messageRow({ attachments: serialiseMessageAttachments([second]) })]
  );
  expect(legacyOnly?.messages[0]?.attachments).toEqual([second]);
});

test("a message row with no parent reads as a linear turn, with no branch keys", () => {
  const message = messageRowToMessage(messageRow());

  expect(message).not.toBeNull();
  // Absent, not null: a row from an older build keeps exactly the shape it had.
  expect(message !== null && "parentId" in message).toBe(false);
  expect(message !== null && "branchAt" in message).toBe(false);
  expect(messageRowToMessage(messageRow({ parentId: null, branchAt: null }))).toEqual(message);
});

test("a forked turn round-trips its parent and fork time", () => {
  const forkAt = "2026-11-28T12:05:00.000Z";
  const message = messageRowToMessage(
    messageRow({ id: "message-2", parentId: "message-1", branchAt: forkAt })
  );

  expect(message?.parentId).toBe("message-1");
  expect(message?.branchAt).toBe(forkAt);
});

test("the message row stores null for a linear turn and the ids for a fork", () => {
  const linear = messageRowValues(storedMessage());
  expect(linear.parentId).toBeNull();
  expect(linear.branchAt).toBeNull();

  const parentId = createId({ randomBytes: createRandomBytes() });
  const forkAt = "2026-11-28T12:05:00.000Z";
  const fork = messageRowValues(storedMessage({ parentId, branchAt: forkAt }));
  expect(String(fork.parentId)).toBe(parentId);
  expect(String(fork.branchAt)).toBe(forkAt);

  // The columns are validated at the write boundary like every other one.
  expect(() => messageRowValues(storedMessage({ parentId: "not-an-id" }))).toThrow();
  expect(() => messageRowValues(storedMessage({ branchAt: "yesterday" }))).toThrow();
});

test("the tool-call table is created whole on a database that predates it", () => {
  const { alters, statements, sql } = upgradeStatements({ toolCall: null });

  // A new table, not a new column: no existing table is rebuilt or altered.
  expect(alters).toEqual([]);
  expect(
    statements.filter((statement) => statement.includes('create table "toolCall"'))
  ).toHaveLength(1);
  for (const column of [
    "conversationId",
    "messageId",
    "name",
    "status",
    "input",
    "output",
    "startedAt"
  ]) {
    expect(sql).toContain(`"${column}" any`);
  }

  // Every row written before the table existed stays exactly as it was.
  expect(sql).not.toContain("drop");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
  expect(sql).not.toContain('alter table "message"');
  expect(sql).not.toContain('alter table "conversation"');
});

test("a database that already has the tool-call table is left alone", () => {
  const { alters, sql } = upgradeStatements({});

  expect(alters).toEqual([]);
  expect(sql).not.toContain('create table "toolCall"');
});

test("the tool-call status accepts exactly the four reported states", () => {
  for (const status of ["running", "completed", "failed", "denied"] as const) {
    expect(String(ToolCallStatus.orThrow(status))).toBe(status);
  }
  expect(() => ToolCallStatus.orThrow("paused")).toThrow();
});

test("message.thinking is one nullable added column and nothing else", () => {
  const { id, conversationId, role, text, deviceId, sentAt, attachments, parentId, branchAt } =
    m1EvoluSchema.message;
  const { alters, statements, sql } = upgradeStatements({
    // The schema of the build before thinking was stored.
    message: {
      id,
      conversationId,
      role,
      text,
      deviceId,
      sentAt,
      attachments,
      parentId,
      branchAt
    }
  });

  expect(alters).toHaveLength(1);
  expect(alters[0]).toContain('add column "thinking" any');
  expect(alters[0]).not.toMatch(/not null/i);
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
  expect(statements.filter((statement) => statement.includes("alter table"))).toHaveLength(1);
});

test("thinking round-trips through the message row", () => {
  const thinking = [
    {
      text: "Read the notes first.",
      startedAt: "2026-11-28T11:59:58.000Z",
      endedAt: "2026-11-28T12:00:00.000Z"
    },
    {
      text: "Then answer.",
      startedAt: "2026-11-28T12:00:01.000Z",
      endedAt: "2026-11-28T12:00:03.000Z"
    }
  ];

  const values = messageRowValues(storedMessage({ thinking }));

  expect(parseMessageThinking(values.thinking as string | null)).toEqual(thinking);
});

test("a reply with no thinking writes null and reads no thinking key", () => {
  const values = messageRowValues(storedMessage());

  expect(values.thinking).toBeNull();
  expect(messageRowToMessage(messageRow({ thinking: null }))).not.toHaveProperty("thinking");
});

test("conversation.executionDeviceId is one nullable added column and nothing else", () => {
  const {
    id,
    title,
    model,
    startedAt,
    pinnedAt,
    archivedAt,
    projectId,
    forkedFromConversationId,
    forkedFromMessageId
  } = m1EvoluSchema.conversation;
  const { alters, statements, sql } = upgradeStatements({
    // The conversation table exactly as the build before this change shipped it.
    conversation: {
      id,
      title,
      model,
      startedAt,
      pinnedAt,
      archivedAt,
      projectId,
      forkedFromConversationId,
      forkedFromMessageId
    }
  });

  expect(alters).toHaveLength(1);
  expect(alters[0]).toContain('alter table "conversation"');
  expect(alters[0]).toContain('add column "executionDeviceId" any');
  // Nullable is the whole point: every conversation written before this build
  // reads NULL, which means "run on this device", instead of becoming invalid.
  expect(alters[0]).not.toMatch(/not null/i);
  expect(statements.filter((statement) => statement.includes("alter table"))).toHaveLength(1);
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("device gains only the nullable controlKey, machineId, and platform columns", () => {
  const { id, deviceId, publicKey, credential, signedAt, revokedAt, label } = m1EvoluSchema.device;
  const { alters, statements, sql } = upgradeStatements({
    // The device table exactly as the build before these columns shipped it.
    device: { id, deviceId, publicKey, credential, signedAt, revokedAt, label }
  });

  expect(alters).toHaveLength(3);
  expect(alters.every((alter) => alter.includes('alter table "device"'))).toBe(true);
  expect(alters[0]).toContain('add column "controlKey" any');
  expect(alters[1]).toContain('add column "machineId" any');
  expect(alters[2]).toContain('add column "platform" any');
  // Nullable is the whole point: every device row written before this build
  // reads NULL for the new columns ("no control key published yet", "unknown
  // machine") instead of becoming invalid.
  for (const alter of alters) {
    expect(alter).not.toMatch(/not null/i);
  }
  expect(statements.filter((statement) => statement.includes("alter table"))).toHaveLength(3);
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("an older device table with controlKey gains only nullable machineId and platform", () => {
  const { id, deviceId, publicKey, credential, signedAt, revokedAt, label, controlKey } =
    m1EvoluSchema.device;
  const { alters, statements, sql } = upgradeStatements({
    device: { id, deviceId, publicKey, credential, signedAt, revokedAt, label, controlKey }
  });

  expect(alters).toHaveLength(2);
  expect(alters[0]).toContain('add column "machineId" any');
  expect(alters[1]).toContain('add column "platform" any');
  for (const alter of alters) {
    expect(alter).not.toMatch(/not null/i);
  }
  expect(statements.filter((statement) => statement.includes("alter table"))).toHaveLength(2);
  expect(sql).not.toContain("drop column");
  expect(sql).not.toContain("drop table");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

function memoryRow(overrides: Record<string, unknown> = {}): MemoryRow {
  return {
    id: "memory-1",
    text: "Prefers dark mode",
    createdAt: NOW,
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null,
    isDeleted: 0,
    ownerId: "owner",
    ...overrides
  } as unknown as MemoryRow;
}

test("a schema without the memory table gains only the memory table", () => {
  const { alters, statements, sql } = upgradeStatements({
    project: m1EvoluSchema.project,
    toolCall: m1EvoluSchema.toolCall,
    memory: null
  });

  // A new table, not a column: no existing table is rebuilt or altered.
  expect(alters).toEqual([]);
  const creates = statements.filter((statement) => statement.includes("create table"));
  expect(creates).toHaveLength(1);
  expect(creates[0]).toContain('create table "memory"');
  for (const column of ["text", "lastUsedAt", "sourceConversationId", "sourceMessageId"]) {
    expect(sql).toContain(`"${column}" any`);
  }
  expect(sql).toContain('"id" text');
  for (const table of ["conversation", "message", "device", "project", "toolCall"]) {
    expect(sql).not.toContain(`create table "${table}"`);
    expect(sql).not.toContain(`alter table "${table}"`);
    expect(sql).not.toContain(`drop table "${table}"`);
  }
  expect(sql).not.toContain("drop ");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("a database that already has the memory table creates and alters nothing", () => {
  const { alters, statements, sql } = upgradeStatements({
    project: m1EvoluSchema.project,
    toolCall: m1EvoluSchema.toolCall,
    memory: m1EvoluSchema.memory
  });

  expect(alters).toEqual([]);
  expect(statements.filter((statement) => statement.includes("create table"))).toEqual([]);
  expect(sql).not.toContain("alter table");
  expect(sql).not.toContain("drop");
  expect(sql).not.toContain("delete from");
  expect(sql).not.toContain("update ");
});

test("a memory row maps every column and round-trips through row values", () => {
  const id = createId({ randomBytes: createRandomBytes() });
  const conversationId = createId({ randomBytes: createRandomBytes() });
  const messageId = createId({ randomBytes: createRandomBytes() });
  const lastUsedAt = "2026-12-01T09:00:00.000Z";

  const values = memoryRowValues({
    id,
    text: "  Prefers   dark\tmode  ",
    lastUsedAt,
    sourceConversationId: conversationId,
    sourceMessageId: messageId
  });
  expect(String(values.id)).toBe(id);
  expect(String(values.text)).toBe("Prefers dark mode");
  expect(String(values.lastUsedAt)).toBe(lastUsedAt);
  expect(String(values.sourceConversationId)).toBe(conversationId);
  expect(String(values.sourceMessageId)).toBe(messageId);

  const mapped = memoryRowToRecord(
    memoryRow({
      id,
      text: values.text,
      lastUsedAt: values.lastUsedAt,
      sourceConversationId: values.sourceConversationId,
      sourceMessageId: values.sourceMessageId,
      updatedAt: "2026-12-02T09:00:00.000Z"
    })
  );
  expect(mapped).toEqual({
    id,
    text: "Prefers dark mode",
    createdAt: NOW,
    updatedAt: "2026-12-02T09:00:00.000Z",
    lastUsedAt,
    sourceConversationId: conversationId,
    sourceMessageId: messageId
  });
});

test("memory row mapping reads absent or null nullable columns as null", () => {
  expect(memoryRowToRecord(memoryRow())).toEqual({
    id: "memory-1",
    text: "Prefers dark mode",
    createdAt: NOW,
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  });
  expect(
    memoryRowToRecord(
      memoryRow({
        updatedAt: undefined,
        lastUsedAt: undefined,
        sourceConversationId: "",
        sourceMessageId: undefined
      })
    )
  ).toMatchObject({
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  });
});

test("deleted and malformed memory rows are dropped", () => {
  expect(memoryRowToRecord(memoryRow({ isDeleted: 1 }))).toBeNull();
  expect(memoryRowToRecord(memoryRow({ isDeleted: true }))).toBeNull();
  expect(memoryRowToRecord(memoryRow({ text: "" }))).toBeNull();
  expect(memoryRowToRecord(memoryRow({ text: undefined }))).toBeNull();
  expect(memoryRowToRecord(memoryRow({ createdAt: "" }))).toBeNull();
  expect(memoryRowToRecord(memoryRow({ id: "" }))).toBeNull();

  expect(
    buildMemories([
      memoryRow({ id: "keeping" }),
      memoryRow({ id: "deleted", isDeleted: 1 }),
      memoryRow({ id: "blank", text: "  " })
    ]).map((memory) => memory.id)
  ).toEqual(["keeping"]);
});

test("memory rows with over-cap or non-normalized text are dropped on read", () => {
  const atCap = "x".repeat(MEMORY_TEXT_MAX);
  expect(memoryRowToRecord(memoryRow({ text: atCap }))?.text).toBe(atCap);
  expect(memoryRowToRecord(memoryRow({ text: "Prefers dark mode" }))?.text).toBe(
    "Prefers dark mode"
  );

  const invalidTexts = [
    "x".repeat(MEMORY_TEXT_MAX + 1),
    "😀".repeat(MEMORY_TEXT_MAX + 1),
    "line one\nline two",
    "line one\r\nline two",
    "double  space",
    " leading",
    "trailing ",
    "tab\there"
  ];
  for (const text of invalidTexts) {
    expect(memoryRowToRecord(memoryRow({ text }))).toBeNull();
  }

  expect(
    buildMemories([
      memoryRow({ id: "keep" }),
      memoryRow({ id: "over-cap", text: "x".repeat(MEMORY_TEXT_MAX + 1) }),
      memoryRow({ id: "multiline", text: "a\nb" }),
      memoryRow({ id: "spaced", text: "a  b" })
    ]).map((memory) => memory.id)
  ).toEqual(["keep"]);
});

test("memories sort newest first with the id as tie-breaker", () => {
  const memories = buildMemories([
    memoryRow({ id: "older", createdAt: "2026-11-20T10:00:00.000Z" }),
    memoryRow({ id: "b", createdAt: "2026-11-30T10:00:00.000Z" }),
    memoryRow({ id: "a", createdAt: "2026-11-30T10:00:00.000Z" }),
    memoryRow({ id: "newest", createdAt: "2026-12-01T10:00:00.000Z" })
  ]);

  expect(memories.map((memory) => memory.id)).toEqual(["newest", "a", "b", "older"]);
});

test("memory text normalisation collapses whitespace and refuses blank or over-cap text", () => {
  expect(normaliseMemoryText("  line one\n\tline two  ")).toBe("line one line two");
  expect(normaliseMemoryText("a".repeat(MEMORY_TEXT_MAX))).toBe("a".repeat(MEMORY_TEXT_MAX));
  expect(normaliseMemoryText("😀".repeat(MEMORY_TEXT_MAX))).toHaveLength(MEMORY_TEXT_MAX * 2);

  expect(() => normaliseMemoryText("   \n\t ")).toThrow();
  expect(() => normaliseMemoryText("a".repeat(MEMORY_TEXT_MAX + 1))).toThrow();
  expect(() => normaliseMemoryText("😀".repeat(MEMORY_TEXT_MAX + 1))).toThrow();

  const id = createId({ randomBytes: createRandomBytes() });
  expect(() =>
    memoryRowValues({
      id,
      text: "   ",
      lastUsedAt: null,
      sourceConversationId: null,
      sourceMessageId: null
    })
  ).toThrow();
  expect(() =>
    memoryRowValues({
      id,
      text: "x".repeat(MEMORY_TEXT_MAX + 1),
      lastUsedAt: null,
      sourceConversationId: null,
      sourceMessageId: null
    })
  ).toThrow();
  // A row's text is validated even when it arrives already normalised.
  expect(
    memoryRowValues({
      id,
      text: "short fact",
      lastUsedAt: null,
      sourceConversationId: null,
      sourceMessageId: null
    }).text
  ).toBeTruthy();
});
