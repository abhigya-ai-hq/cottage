import { expect, test } from "bun:test";
import { createBuffer, maxMutationSize } from "@evolu/common";
import { DbChange, createTimestamp, encodeDbChange } from "@evolu/common/local-first";
import {
  PROJECT_INSTRUCTIONS_MAX_LENGTH,
  PROJECT_NAME_MAX_LENGTH,
  type M1Evolu
} from "./evoluSchema";
import {
  ConversationPersistenceError,
  conversationRepositoryFor,
  createEvoluConversationRepository
} from "./evoluConversations";
import { M1_PHOTO_MAX_BYTES } from "./photos";
import { createMessage, newConversation, branchConversation as buildBranch } from "./session";

type Row = Record<string, unknown>;
const SMALL_ATTACHMENT = {
  id: "image-1",
  type: "image/png" as const,
  name: "invoice.png",
  size: 3,
  description: "",
  data: "AAAA"
};
type TableName = "conversation" | "message" | "project" | "messageAttachment";
type Tables = {
  conversation: Row[];
  message: Row[];
  project: Row[];
  messageAttachment: Row[];
};

function createFakeEvolu(
  initial: {
    conversations?: Row[];
    messages?: Row[];
    projects?: Row[];
    messageAttachments?: Row[];
  } = {},
  shared?: Tables
): {
  evolu: M1Evolu;
  tables: Tables;
  failNextMessage: () => void;
  /** Fails the `ordinal`-th message write counted from this call. */
  failMessageWriteAt: (ordinal: number) => void;
  /** Fails the `ordinal`-th attachment-row write counted from this call. */
  failAttachmentWriteAt: (ordinal: number) => void;
} {
  const tables: Tables = shared ?? {
    conversation: [...(initial.conversations ?? [])],
    message: [...(initial.messages ?? [])],
    project: [...(initial.projects ?? [])],
    messageAttachment: [...(initial.messageAttachments ?? [])]
  };
  let nextMessageFails = false;
  let messageWrites = 0;
  let failAtWrite: number | null = null;
  let attachmentWrites = 0;
  let failAttachmentAtWrite: number | null = null;

  function rowsFor(query: unknown): Row[] {
    const sql = String(query);
    if (sql.includes("project")) return tables.project;
    if (sql.includes("messageAttachment")) return tables.messageAttachment;
    return sql.includes("message") ? tables.message : tables.conversation;
  }

  const evolu = {
    upsert(
      table: TableName,
      values: Row,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      if (table === "message") messageWrites += 1;
      if (table === "messageAttachment") attachmentWrites += 1;
      if (table === "message" && nextMessageFails) {
        nextMessageFails = false;
        options?.onError?.(new Error("refused"));
        return { id: values.id };
      }
      if (table === "message" && failAtWrite !== null && messageWrites === failAtWrite) {
        failAtWrite = null;
        options?.onError?.(new Error("refused"));
        return { id: values.id };
      }
      if (
        table === "messageAttachment" &&
        failAttachmentAtWrite !== null &&
        attachmentWrites === failAttachmentAtWrite
      ) {
        failAttachmentAtWrite = null;
        options?.onError?.(new Error("refused"));
        return { id: values.id };
      }
      tables[table].push({
        ...values,
        createdAt: values.createdAt ?? new Date().toISOString(),
        updatedAt: null,
        isDeleted: 0,
        ownerId: "owner"
      });
      options?.onSuccess?.();
      return { id: values.id };
    },
    update(
      table: TableName,
      values: Row,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      const row = tables[table].find((item) => item.id === values.id);
      if (!row) {
        options?.onError?.(new Error("missing"));
        return { id: values.id };
      }
      Object.assign(row, values);
      options?.onSuccess?.();
      return { id: values.id };
    },
    async loadQuery(query: unknown) {
      return rowsFor(query);
    },
    getQueryRows(query: unknown) {
      return rowsFor(query);
    },
    subscribeQuery() {
      return () => () => {};
    }
  } as unknown as M1Evolu;

  return {
    evolu,
    tables,
    failNextMessage: () => {
      nextMessageFails = true;
    },
    failMessageWriteAt: (ordinal: number) => {
      messageWrites = 0;
      failAtWrite = ordinal;
    },
    failAttachmentWriteAt: (ordinal: number) => {
      attachmentWrites = 0;
      failAttachmentAtWrite = ordinal;
    }
  };
}

test("repository appends and maps conversations through Evolu rows", async () => {
  const { evolu } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  expect(await repository.load()).toEqual([]);

  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const user = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, user);

  const [record] = repository.getSnapshot();
  expect(record?.id).toBe(conversation.id);
  expect(record?.title).toBe("First prompt");
  expect(record?.model).toBe("gpt-oss-120b");
  expect(record?.messages).toHaveLength(1);
  expect(record?.messages[0]?.role).toBe("user");

  const assistant = createMessage(conversation, [user], {
    role: "assistant",
    text: "hello back",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, assistant);
  expect(repository.getSnapshot()[0]?.messages.map((message) => message.text)).toEqual([
    "hello",
    "hello back"
  ]);

  repository.dispose();
});

test("repository soft-deletes a message, a conversation, and everything", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "Delete me");
  const user = createMessage(conversation, [], {
    role: "user",
    text: "one",
    deviceId: "d",
    attachments: [SMALL_ATTACHMENT]
  });
  await repository.appendMessage(conversation, user);

  await repository.removeMessage(user.id);
  expect(repository.getSnapshot()).toEqual([]);
  expect(tables.message[0]?.isDeleted).toBe(1);
  expect(tables.messageAttachment[0]?.isDeleted).toBe(1);

  const second = newConversation("gpt-oss-120b", "Clear me");
  const secondMessage = createMessage(second, [], {
    role: "user",
    text: "two",
    deviceId: "d",
    attachments: [SMALL_ATTACHMENT]
  });
  await repository.appendMessage(second, secondMessage);
  await repository.deleteConversation(second.id);
  expect(repository.getSnapshot()).toEqual([]);
  expect(tables.conversation.every((row) => row.isDeleted === 1)).toBe(true);
  expect(tables.message.every((row) => row.isDeleted === 1)).toBe(true);
  expect(tables.messageAttachment.every((row) => row.isDeleted === 1)).toBe(true);

  const third = newConversation("gpt-oss-120b", "Clear all");
  const thirdMessage = createMessage(third, [], {
    role: "user",
    text: "three",
    deviceId: "d",
    attachments: [SMALL_ATTACHMENT]
  });
  await repository.appendMessage(third, thirdMessage);
  await repository.clearAll();
  expect(repository.getSnapshot()).toEqual([]);
  expect(tables.conversation.every((row) => row.isDeleted === 1)).toBe(true);
  expect(tables.message.every((row) => row.isDeleted === 1)).toBe(true);
  expect(tables.messageAttachment.every((row) => row.isDeleted === 1)).toBe(true);

  repository.dispose();
});

test("a refused message rolls back the blank conversation and rejects", async () => {
  const { evolu, tables, failNextMessage } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "Will fail");
  const message = createMessage(conversation, [], { role: "user", text: "lost", deviceId: "d" });
  failNextMessage();

  await expect(repository.appendMessage(conversation, message)).rejects.toThrow();
  expect(repository.getSnapshot()).toEqual([]);
  expect(tables.conversation).toHaveLength(1);
  expect(tables.conversation[0]?.isDeleted).toBe(1);
  expect(tables.message).toHaveLength(0);

  repository.dispose();
});

test("renames persist, trim whitespace, and reject blank or over-long titles", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);

  await repository.renameConversation(conversation.id, "  Quarter plan  ");
  expect(repository.getSnapshot()[0]?.title).toBe("Quarter plan");
  expect(tables.conversation[0]?.title).toBe("Quarter plan");

  await expect(repository.renameConversation(conversation.id, "   ")).rejects.toBeInstanceOf(
    ConversationPersistenceError
  );
  await expect(
    repository.renameConversation(conversation.id, "x".repeat(101))
  ).rejects.toBeInstanceOf(ConversationPersistenceError);
  expect(repository.getSnapshot()[0]?.title).toBe("Quarter plan");
  expect(tables.conversation[0]?.title).toBe("Quarter plan");

  repository.dispose();
});

test("a model switch persists, trims, and leaves the earlier model on refusal", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);

  await repository.setConversationModel(conversation.id, "  deepseek-v4-1-flash  ");
  expect(repository.getSnapshot()[0]?.model).toBe("deepseek-v4-1-flash");
  expect(tables.conversation[0]?.model).toBe("deepseek-v4-1-flash");

  await expect(repository.setConversationModel(conversation.id, "   ")).rejects.toBeInstanceOf(
    ConversationPersistenceError
  );
  expect(repository.getSnapshot()[0]?.model).toBe("deepseek-v4-1-flash");

  repository.dispose();
});

test("pinning and unpinning change only the pin column", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);

  const pinnedAt = "2026-11-30T10:00:00.000Z";
  await repository.setConversationPinned(conversation.id, pinnedAt);
  expect(repository.getSnapshot()[0]?.pinnedAt).toBe(pinnedAt);
  expect(tables.conversation[0]).toMatchObject({
    title: "First prompt",
    model: "gpt-oss-120b",
    pinnedAt
  });

  await repository.setConversationPinned(conversation.id, null);
  expect(repository.getSnapshot()[0]?.pinnedAt).toBeNull();
  expect(tables.conversation[0]?.pinnedAt).toBeNull();

  await expect(
    repository.setConversationPinned(conversation.id, "not-a-date")
  ).rejects.toBeInstanceOf(ConversationPersistenceError);
  expect(tables.conversation[0]?.pinnedAt).toBeNull();

  repository.dispose();
});

test("archiving and unarchiving change only the archive column", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);

  const pinnedAt = "2026-11-30T10:00:00.000Z";
  await repository.setConversationPinned(conversation.id, pinnedAt);

  const archivedAt = "2026-11-30T11:00:00.000Z";
  await repository.setConversationArchived(conversation.id, archivedAt);
  expect(repository.getSnapshot()[0]?.archivedAt).toBe(archivedAt);
  expect(tables.conversation[0]).toMatchObject({
    title: "First prompt",
    model: "gpt-oss-120b",
    pinnedAt,
    archivedAt
  });

  // Restoring clears the archive time and leaves the pin for the Pinned section.
  await repository.setConversationArchived(conversation.id, null);
  expect(repository.getSnapshot()[0]?.archivedAt).toBeNull();
  expect(repository.getSnapshot()[0]?.pinnedAt).toBe(pinnedAt);
  expect(tables.conversation[0]?.archivedAt).toBeNull();
  expect(tables.conversation[0]?.pinnedAt).toBe(pinnedAt);

  await expect(
    repository.setConversationArchived(conversation.id, "not-a-date")
  ).rejects.toBeInstanceOf(ConversationPersistenceError);
  expect(tables.conversation[0]?.archivedAt).toBeNull();

  repository.dispose();
});

test("creates a project, trims its name, and lists it without a conversation", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();
  expect(repository.getProjects()).toEqual([]);

  const id = await repository.createProject("  Pilot renewal  ");
  expect(id).toHaveLength(22);
  expect(repository.getProjects()).toEqual([
    { id, name: "Pilot renewal", createdAt: expect.any(String), instructions: null }
  ]);
  expect(tables.project).toHaveLength(1);
  expect(tables.project[0]).toMatchObject({
    id,
    name: "Pilot renewal",
    instructions: null,
    isDeleted: 0
  });

  // An empty project is a real place: it is listed with no conversation.
  expect(repository.getSnapshot()).toEqual([]);

  // Unchanged project rows keep their snapshot identity, so a conversation
  // update does not re-render every project row.
  const first = repository.getProjects();
  expect(repository.getProjects()).toBe(first);

  await expect(repository.createProject("   ")).rejects.toBeInstanceOf(
    ConversationPersistenceError
  );
  await expect(repository.createProject("x".repeat(101))).rejects.toBeInstanceOf(
    ConversationPersistenceError
  );
  expect(tables.project).toHaveLength(1);

  repository.dispose();
});

test("a project name is stored whole, up to the column's limit", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  // The rail caps its field at this number, so the longest name a reader can
  // type is also the longest name the column accepts. Nothing shortens it.
  const longest = "n".repeat(PROJECT_NAME_MAX_LENGTH);
  const id = await repository.createProject(longest);
  expect(repository.getProjects()).toEqual([
    { id, name: longest, createdAt: expect.any(String), instructions: null }
  ]);
  expect(tables.project[0]).toMatchObject({ id, name: longest });

  await expect(
    repository.createProject("n".repeat(PROJECT_NAME_MAX_LENGTH + 1))
  ).rejects.toBeInstanceOf(ConversationPersistenceError);
  expect(tables.project).toHaveLength(1);

  repository.dispose();
});

test("a new project starts with no instructions", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const id = await repository.createProject("Pilot");
  expect(repository.getProjects()).toEqual([
    { id, name: "Pilot", createdAt: expect.any(String), instructions: null }
  ]);
  // The create writes the column as NULL rather than leaving it out, so the
  // row is complete and the surface never sees a missing field.
  expect(tables.project[0]?.instructions).toBeNull();

  repository.dispose();
});

test("sets a project's instructions, trimming the text and leaving the name alone", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const id = await repository.createProject("Pilot");
  await repository.setProjectInstructions(id, "  Answer in French.  ");

  expect(repository.getProjects()[0]?.instructions).toBe("Answer in French.");
  expect(tables.project[0]).toMatchObject({
    name: "Pilot",
    instructions: "Answer in French."
  });

  repository.dispose();
});

test("empty and whitespace-only instructions clear the column to null", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const id = await repository.createProject("Pilot");

  await repository.setProjectInstructions(id, "First pass");
  expect(repository.getProjects()[0]?.instructions).toBe("First pass");

  await repository.setProjectInstructions(id, "   \n\t  ");
  expect(repository.getProjects()[0]?.instructions).toBeNull();
  expect(tables.project[0]?.instructions).toBeNull();

  await repository.setProjectInstructions(id, "Second pass");
  await repository.setProjectInstructions(id, "");
  expect(repository.getProjects()[0]?.instructions).toBeNull();
  expect(tables.project[0]?.instructions).toBeNull();

  await repository.setProjectInstructions(id, "Third pass");
  await repository.setProjectInstructions(id, null);
  expect(repository.getProjects()[0]?.instructions).toBeNull();
  expect(tables.project[0]?.instructions).toBeNull();

  repository.dispose();
});

test("a project's instructions are stored whole up to the cap and refused over it", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const id = await repository.createProject("Pilot");
  // The cap is a refusal, not a silent shorten: the writer decides how to trim.
  const longest = "i".repeat(PROJECT_INSTRUCTIONS_MAX_LENGTH);
  await repository.setProjectInstructions(id, `  ${longest}  `);
  expect(repository.getProjects()[0]?.instructions).toBe(longest);
  expect(tables.project[0]?.instructions).toBe(longest);

  await expect(
    repository.setProjectInstructions(id, "i".repeat(PROJECT_INSTRUCTIONS_MAX_LENGTH + 1))
  ).rejects.toBeInstanceOf(ConversationPersistenceError);
  // The refused write left the stored text exactly as it was.
  expect(repository.getProjects()[0]?.instructions).toBe(longest);
  expect(tables.project[0]?.instructions).toBe(longest);

  repository.dispose();
});

test("project instructions survive a row round trip to another device", async () => {
  const tables: Tables = { conversation: [], message: [], project: [], messageAttachment: [] };

  const first = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  await first.load();
  const projectId = await first.createProject("Pilot");
  await first.setProjectInstructions(projectId, "Keep answers under 200 words.");

  // A second device reads the same synced project row.
  const second = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  await second.load();
  expect(second.getProjects()).toEqual([
    {
      id: projectId,
      name: "Pilot",
      createdAt: expect.any(String),
      instructions: "Keep answers under 200 words."
    }
  ]);

  // A clear syncs too, so the other device ends with no instructions rather
  // than the previous text.
  await first.setProjectInstructions(projectId, null);
  const third = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  await third.load();
  expect(third.getProjects()[0]?.instructions).toBeNull();

  first.dispose();
  second.dispose();
  third.dispose();
});

test("a project row written before the column existed reads no instructions", async () => {
  const { evolu } = createFakeEvolu({
    projects: [
      { id: "aaaa", name: "Older", createdAt: "2026-11-20T10:00:00.000Z", isDeleted: 0 },
      {
        id: "bbbb",
        name: "Nulled",
        createdAt: "2026-11-21T10:00:00.000Z",
        instructions: null,
        isDeleted: 0
      }
    ]
  });
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  // Absent and NULL both map to null, which is "no instructions", the same
  // value a cleared project stores.
  expect(repository.getProjects().map((project) => project.instructions)).toEqual([null, null]);

  repository.dispose();
});

test("renames a project without touching its conversations", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const projectId = await repository.createProject("Pilot");
  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);
  await repository.setConversationProject(conversation.id, projectId);

  await repository.renameProject(projectId, "  Renewal  ");
  expect(repository.getProjects()[0]?.name).toBe("Renewal");
  expect(tables.project[0]).toMatchObject({ name: "Renewal" });
  expect(repository.getSnapshot()[0]?.projectId).toBe(projectId);

  await expect(repository.renameProject(projectId, "  ")).rejects.toBeInstanceOf(
    ConversationPersistenceError
  );
  expect(repository.getProjects()[0]?.name).toBe("Renewal");

  repository.dispose();
});

test("moving a conversation files only the project column", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);

  const projectId = await repository.createProject("Pilot");
  await repository.setConversationProject(conversation.id, projectId);
  expect(repository.getSnapshot()[0]?.projectId).toBe(projectId);
  expect(tables.conversation[0]).toMatchObject({
    title: "First prompt",
    projectId
  });

  await repository.setConversationProject(conversation.id, null);
  expect(repository.getSnapshot()[0]?.projectId).toBeNull();
  expect(tables.conversation[0]?.projectId).toBeNull();
  expect(tables.conversation[0]?.title).toBe("First prompt");

  await expect(
    repository.setConversationProject(conversation.id, "not-an-id")
  ).rejects.toBeInstanceOf(ConversationPersistenceError);
  expect(tables.conversation[0]?.projectId).toBeNull();

  repository.dispose();
});

test("a conversation born in a project is filed by its first save, not a second write", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const projectId = await repository.createProject("Pilot");
  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message, { projectId });

  // The row is created already filed: one conversation upsert, carrying the id.
  expect(tables.conversation).toHaveLength(1);
  expect(tables.conversation[0]).toMatchObject({ title: "First prompt", projectId });
  expect(repository.getSnapshot()[0]?.projectId).toBe(projectId);

  // A later turn in the same conversation leaves the filing alone, even when
  // the append names no project.
  const reply = createMessage(conversation, [message], {
    role: "assistant",
    text: "hi",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, reply);
  expect(tables.conversation).toHaveLength(1);
  expect(repository.getSnapshot()[0]?.projectId).toBe(projectId);

  repository.dispose();
});

test("a conversation born without a project stays ungrouped", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "Loose");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);
  expect(tables.conversation[0]?.projectId ?? null).toBeNull();
  expect(repository.getSnapshot()[0]?.projectId ?? null).toBeNull();

  repository.dispose();
});

test("deleting a project keeps its conversations and clears only the project row", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const projectId = await repository.createProject("Pilot");
  const conversation = newConversation("gpt-oss-120b", "Kept");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);
  await repository.setConversationProject(conversation.id, projectId);

  await repository.deleteProject(projectId);

  // The project is gone; the conversation row is untouched, so the sidebar
  // resolves its dangling id to the ungrouped list.
  expect(repository.getProjects()).toEqual([]);
  expect(tables.project[0]).toMatchObject({ id: projectId, isDeleted: 1 });
  expect(repository.getSnapshot()[0]?.id).toBe(conversation.id);
  expect(repository.getSnapshot()[0]?.projectId).toBe(projectId);
  expect(tables.conversation).toHaveLength(1);
  expect(tables.conversation[0]?.isDeleted).toBe(0);
  expect(tables.message[0]?.isDeleted).toBe(0);

  repository.dispose();
});

test("lists projects newest first and filters deleted rows", async () => {
  const { evolu } = createFakeEvolu({
    projects: [
      { id: "aaaa", name: "Older", createdAt: "2026-11-20T10:00:00.000Z", isDeleted: 0 },
      { id: "bbbb", name: "Newest", createdAt: "2026-11-30T10:00:00.000Z", isDeleted: 0 },
      { id: "cccc", name: "Deleted", createdAt: "2026-11-29T10:00:00.000Z", isDeleted: 1 }
    ]
  });
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  expect(repository.getProjects().map((project) => project.name)).toEqual(["Newest", "Older"]);

  repository.dispose();
});

test("a rename and a pin from two devices converge without clobbering", async () => {
  const tables: Tables = { conversation: [], message: [], project: [], messageAttachment: [] };

  const first = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  await first.load();
  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await first.appendMessage(conversation, message);
  await first.renameConversation(conversation.id, "Shared plan");

  // A second device receives the renamed row before it pins it.
  const second = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  const [seenBySecond] = await second.load();
  expect(seenBySecond?.title).toBe("Shared plan");
  await second.setConversationPinned(conversation.id, "2026-11-30T10:00:00.000Z");

  // A third device sees both column writes: Evolu merges each column on its
  // own timestamp, and neither write rewrote the other column.
  const third = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  const [seenByThird] = await third.load();
  expect(seenByThird).toMatchObject({
    title: "Shared plan",
    pinnedAt: "2026-11-30T10:00:00.000Z"
  });
  expect(tables.conversation[0]).toMatchObject({
    title: "Shared plan",
    pinnedAt: "2026-11-30T10:00:00.000Z"
  });

  first.dispose();
  second.dispose();
  third.dispose();
});

test("records resolve the repository that produced them", async () => {
  const { evolu } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);

  const record = repository.getSnapshot()[0]!;
  expect(conversationRepositoryFor(record)).toBe(repository);
  expect(conversationRepositoryFor({ ...record, id: "copied-record" })).toBeNull();

  repository.dispose();
});

test("branch provenance maps both ways and writes the whole branch", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const projectId = await repository.createProject("Pilot");
  const source = newConversation("gpt-oss-120b", "Invoice subject");
  const attachment = SMALL_ATTACHMENT;
  const prompt = {
    ...createMessage(source, [], {
      role: "user",
      text: "hello",
      deviceId: "device-a"
    }),
    attachments: [attachment]
  };
  const reply = createMessage(source, [prompt], {
    role: "assistant",
    text: "hello back",
    deviceId: "device-a"
  });
  await repository.appendMessage(source, prompt);
  await repository.appendMessage(source, reply);

  const branch = buildBranch(
    { ...source, projectId, messages: [prompt, reply] },
    [prompt, reply],
    new Date("2026-12-03T12:00:00.000Z")
  );
  await repository.branchConversation(branch);

  // The conversation row carries the provenance and the inherited project.
  expect(tables.conversation.find((row) => row.id === branch.id)).toMatchObject({
    forkedFromConversationId: source.id,
    forkedFromMessageId: reply.id,
    projectId
  });
  expect(tables.message.filter((row) => row.conversationId === branch.id)).toHaveLength(2);
  expect(tables.message.find((row) => row.id === prompt.id)?.attachments).toBeNull();
  const branchMessageIds = tables.message
    .filter((row) => row.conversationId === branch.id)
    .map((row) => String(row.id));
  expect(
    tables.messageAttachment.filter((row) => branchMessageIds.includes(String(row.messageId)))
  ).toHaveLength(1);

  const record = repository.getSnapshot().find((item) => item.id === branch.id);
  expect(record?.forkedFromConversationId).toBe(source.id);
  expect(record?.forkedFromMessageId).toBe(reply.id);
  expect(record?.messages.map((message) => message.text)).toEqual(["hello", "hello back"]);
  expect(record?.messages[0]?.attachments).toEqual([attachment]);

  // And a second device reads the same provenance off those rows.
  const second = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  const seen = (await second.load()).find((item) => item.id === branch.id);
  expect(seen?.forkedFromConversationId).toBe(source.id);
  expect(seen?.forkedFromMessageId).toBe(reply.id);
  expect(seen?.projectId).toBe(projectId);
  expect(seen?.messages.map((message) => message.text)).toEqual(["hello", "hello back"]);

  repository.dispose();
  second.dispose();
});

test("a refused message rolls back every earlier copy in the new branch", async () => {
  const { evolu, tables, failMessageWriteAt } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const source = newConversation("gpt-oss-120b", "Invoice subject");
  const first = createMessage(source, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  const second = createMessage(source, [first], {
    role: "assistant",
    text: "hello back",
    deviceId: "device-a"
  });
  const third = createMessage(source, [first, second], {
    role: "user",
    text: "and one more",
    deviceId: "device-a"
  });
  await repository.appendMessage(source, first);
  await repository.appendMessage(source, second);
  await repository.appendMessage(source, third);

  const branch = buildBranch(
    { ...source, messages: [first, second, third] },
    [first, second, third],
    new Date("2026-12-03T12:00:00.000Z")
  );
  // The second copy is refused, so the first was already stored when the write
  // failed. That is the leak this rollback closes.
  failMessageWriteAt(2);

  await expect(repository.branchConversation(branch)).rejects.toThrow();

  const branchRows = tables.message.filter((row) => row.conversationId === branch.id);
  // Only the first copy landed, and it is soft-deleted with the conversation.
  expect(branchRows.map((row) => row.text)).toEqual([first.text]);
  expect(branchRows.every((row) => row.isDeleted === 1)).toBe(true);
  expect(tables.conversation.find((row) => row.id === branch.id)?.isDeleted).toBe(1);

  // A fresh device reading those rows sees neither the half-written chat nor
  // its orphaned turn.
  const fresh = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  const seen = await fresh.load();
  expect(seen.some((item) => item.id === branch.id)).toBe(false);
  expect(
    seen.flatMap((item) => item.messages).some((message) => message.conversationId === branch.id)
  ).toBe(false);
  expect(repository.getSnapshot().some((item) => item.id === branch.id)).toBe(false);

  repository.dispose();
  fresh.dispose();
});

test("a full-size synced photo is its own messageAttachment row within Evolu's mutation budget", async () => {
  const { evolu, tables } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const raw = Buffer.alloc(M1_PHOTO_MAX_BYTES, 7);
  const attachment = {
    id: "image-large",
    type: "image/jpeg" as const,
    name: "large.jpg",
    size: raw.length,
    description: "",
    data: raw.toString("base64")
  };
  const conversation = newConversation("gpt-oss-120b", "Large photo");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "Describe this",
    deviceId: "device-a",
    attachments: [attachment]
  });
  await repository.appendMessage(conversation, message);

  // The message row carries no base64: only the attachment row does, so a
  // photo can use the full stored-size cap without overflowing the mutation.
  expect(tables.message[0]?.attachments).toBeNull();
  expect(tables.messageAttachment).toHaveLength(1);
  const row = tables.messageAttachment[0]!;
  expect(row).toMatchObject({
    messageId: message.id,
    position: 0,
    isDeleted: 0
  });
  const encoded = createBuffer();
  const change = DbChange.orThrow({
    table: "messageAttachment",
    id: row.id as never,
    values: {
      messageId: row.messageId,
      position: row.position,
      attachment: row.attachment
    } as never,
    isInsert: true,
    isDelete: false
  } as never);
  encodeDbChange(encoded, { timestamp: createTimestamp(), change });
  expect(encoded.getLength()).toBeLessThan(maxMutationSize);

  // A fresh device joins the attachment row back onto its message.
  const second = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  const [record] = await second.load();
  expect(record?.messages[0]?.attachments).toEqual([attachment]);

  repository.dispose();
  second.dispose();
});

test("a refused attachment row rolls back its message and leaves the earlier turns", async () => {
  const { evolu, tables, failAttachmentWriteAt } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const conversation = newConversation("gpt-oss-120b", "Two photos");
  const first = createMessage(conversation, [], {
    role: "user",
    text: "first",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, first);

  const second = createMessage(conversation, [first], {
    role: "user",
    text: "with two photos",
    deviceId: "device-a",
    attachments: [SMALL_ATTACHMENT, { ...SMALL_ATTACHMENT, id: "image-2", name: "receipt.png" }]
  });
  // The message row and first photo row were written when the second photo
  // row is refused. Both must be soft-deleted so no half-written turn syncs.
  failAttachmentWriteAt(2);

  await expect(repository.appendMessage(conversation, second)).rejects.toThrow();
  expect(
    tables.message.filter((row) => row.id === second.id).every((row) => row.isDeleted === 1)
  ).toBe(true);
  const written = tables.messageAttachment.filter((row) => row.messageId === second.id);
  expect(written).toHaveLength(1);
  expect(written.every((row) => row.isDeleted === 1)).toBe(true);

  const fresh = createEvoluConversationRepository(createFakeEvolu({}, tables).evolu);
  const [seen] = await fresh.load();
  expect(seen?.messages.map((message) => message.text)).toEqual(["first"]);

  repository.dispose();
  fresh.dispose();
});

test("a refused attachment row also rolls back earlier branch copies and their photos", async () => {
  const { evolu, tables, failAttachmentWriteAt } = createFakeEvolu();
  const repository = createEvoluConversationRepository(evolu);
  await repository.load();

  const source = newConversation("gpt-oss-120b", "Subject");
  const first = createMessage(source, [], {
    role: "user",
    text: "first",
    deviceId: "device-a",
    attachments: [SMALL_ATTACHMENT]
  });
  const second = createMessage(source, [first], {
    role: "assistant",
    text: "reply",
    deviceId: "device-a",
    attachments: [SMALL_ATTACHMENT]
  });
  await repository.appendMessage(source, first);
  await repository.appendMessage(source, second);
  const branch = buildBranch(
    { ...source, messages: [first, second] },
    [first, second],
    new Date("2026-12-03T12:00:00.000Z")
  );

  // The first branch copy's attachment row lands; the second copy's does not.
  failAttachmentWriteAt(2);
  await expect(repository.branchConversation(branch)).rejects.toThrow();

  const branchMessageIds = tables.message
    .filter((row) => row.conversationId === branch.id)
    .map((row) => String(row.id));
  expect(branchMessageIds.length).toBeGreaterThan(0);
  expect(
    tables.message
      .filter((row) => row.conversationId === branch.id)
      .every((row) => row.isDeleted === 1)
  ).toBe(true);
  const branchAttachments = tables.messageAttachment.filter((row) =>
    branchMessageIds.includes(String(row.messageId))
  );
  expect(branchAttachments).toHaveLength(1);
  expect(branchAttachments.every((row) => row.isDeleted === 1)).toBe(true);
  expect(tables.conversation.find((row) => row.id === branch.id)?.isDeleted).toBe(1);

  repository.dispose();
});
