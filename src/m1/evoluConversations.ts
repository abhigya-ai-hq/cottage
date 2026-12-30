/**
 * Conversation repository over Evolu.
 *
 * Writes resolve only after Evolu stored them (`onSuccess`) and reject on a
 * refused or failed mutation (`onError`). The UI uses that to fail closed: it
 * never reports a conversation as saved when the database refused the change.
 */

import {
  DateIso,
  NonEmptyTrimmedString,
  NonEmptyTrimmedString100,
  createId,
  createRandomBytes
} from "@evolu/common";
import {
  ConversationId,
  MessageAttachmentId,
  MessageId,
  PROJECT_INSTRUCTIONS_MAX_LENGTH,
  PROJECT_INSTRUCTIONS_TOO_LONG,
  ProjectId,
  allConversationsQuery,
  allMessageAttachmentsQuery,
  allMessagesQuery,
  allProjectsQuery,
  buildConversationRecords,
  buildProjects,
  conversationRowValues,
  messageAttachmentRowValues,
  messageRowValues,
  projectRowValues,
  type ConversationRow,
  type MessageAttachmentRow,
  type MessageRow,
  type M1Evolu,
  type ProjectRow
} from "./evoluSchema";
import type { ConversationRecord, ProjectRecord } from "./conversationStore";
import { clearMessagePhotos, deleteMessagePhotos } from "./photoStore";
import type { Conversation, Message } from "./session";

export class ConversationPersistenceError extends Error {
  constructor(message = "The conversation change could not be stored.") {
    super(message);
    this.name = "ConversationPersistenceError";
  }
}

/**
 * Options for a message append. A conversation is created by its first saved
 * message, so `projectId` names where it is born — later turns ignore it.
 * Absent or null leaves the conversation ungrouped.
 */
export interface AppendMessageOptions {
  readonly projectId?: string | null;
}

export interface ConversationHistoryRepository {
  /** Loads the initial rows and starts subscriptions. Idempotent. */
  load(): Promise<ConversationRecord[]>;
  /** Stable snapshot for React 18's useSyncExternalStore. */
  getSnapshot(): ConversationRecord[];
  subscribe(listener: () => void): () => void;
  appendMessage(
    conversation: Conversation,
    message: Message,
    options?: AppendMessageOptions
  ): Promise<void>;
  /**
   * Writes a branched conversation and every copied message.
   *
   * A branch is created whole: a refused message write rolls the conversation
   * row back, because a header with no turns would sync to the other devices as
   * a real chat. The caller navigates only after this resolves.
   */
  branchConversation(conversation: ConversationRecord): Promise<void>;
  removeMessage(messageId: string): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;
  /** Renames one conversation. Blank or over-long titles are refused. */
  renameConversation(conversationId: string, title: string): Promise<void>;
  /** Switches the model subsequent turns use. Blank or over-long names are refused. */
  setConversationModel(conversationId: string, model: string): Promise<void>;
  /** Sets the pin time, or clears the pin with null. */
  setConversationPinned(conversationId: string, pinnedAt: string | null): Promise<void>;
  /** Sets the archive time, or returns the conversation to the live list with null. */
  setConversationArchived(conversationId: string, archivedAt: string | null): Promise<void>;
  /**
   * Live projects, newest first, with a stable identity between emits so the
   * sidebar can read them through React 18's `useSyncExternalStore`.
   */
  getProjects(): readonly ProjectRecord[];
  /** Creates a live project from a name and returns its id. */
  createProject(name: string): Promise<string>;
  /** Renames one project. Blank or over-long names are refused. */
  renameProject(projectId: string, name: string): Promise<void>;
  /**
   * Sets one project's own instructions, or clears them with null.
   *
   * The text is trimmed; empty or whitespace-only stores NULL, and anything
   * over `PROJECT_INSTRUCTIONS_MAX_LENGTH` is refused rather than shortened.
   */
  setProjectInstructions(projectId: string, text: string | null): Promise<void>;
  /**
   * Deletes the project only. Its conversations keep their `projectId`, which
   * no longer resolves to a live project, so they render ungrouped.
   */
  deleteProject(projectId: string): Promise<void>;
  /** Files a conversation into a project, or returns it to the ungrouped list with null. */
  setConversationProject(conversationId: string, projectId: string | null): Promise<void>;
  clearAll(): Promise<void>;
  dispose(): void;
}

/**
 * The slice of the history repository that owns projects.
 *
 * A record names its repository, but an empty record list names nothing, so a
 * rail that derives projects from records loses them exactly when the last
 * conversation is deleted. The shell passes this slice instead, built from the
 * Evolu runtime, so the project list resolves with zero conversations.
 */
export type ProjectRepository = Pick<
  ConversationHistoryRepository,
  | "getProjects"
  | "subscribe"
  | "createProject"
  | "renameProject"
  | "deleteProject"
  | "setProjectInstructions"
>;

/**
 * The live repository that produced `record`.
 *
 * A record is a plain value, so the sidebar asks which repository owns the row
 * it is acting on when the shell does not supply a handler. Records created
 * outside a repository (legacy local storage, stories, tests) have no owner,
 * and the sidebar does not offer actions it cannot save.
 */
const recordOwners = new WeakMap<ConversationRecord, ConversationHistoryRepository>();

export function conversationRepositoryFor(
  record: ConversationRecord
): ConversationHistoryRepository | null {
  return recordOwners.get(record) ?? null;
}

/** The conversation columns a user action may change. */
type ConversationUpdate = {
  readonly title?: NonNullable<ConversationRow["title"]>;
  readonly model?: NonNullable<ConversationRow["model"]>;
  readonly pinnedAt?: ConversationRow["pinnedAt"];
  readonly archivedAt?: ConversationRow["archivedAt"];
  readonly projectId?: ConversationRow["projectId"];
};

function mutation(
  write: (options: { onSuccess: () => void; onError: (error: unknown) => void }) => unknown
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      write({
        onSuccess: () => {
          if (settled) return;
          settled = true;
          resolve();
        },
        onError: () => {
          if (settled) return;
          settled = true;
          reject(new ConversationPersistenceError());
        }
      });
    } catch {
      settled = true;
      reject(new ConversationPersistenceError());
    }
  });
}

export function createEvoluConversationRepository(evolu: M1Evolu): ConversationHistoryRepository {
  let snapshot: ConversationRecord[] = [];
  let projectSnapshot: readonly ProjectRecord[] = [];
  let conversationRows: readonly ConversationRow[] = [];
  let messageRows: readonly MessageRow[] = [];
  let projectRows: readonly ProjectRow[] = [];
  let attachmentRows: readonly MessageAttachmentRow[] = [];
  let loaded = false;
  let loading: Promise<ConversationRecord[]> | null = null;
  const listeners = new Set<() => void>();
  const unsubscribers: Array<() => void> = [];
  let subscribed = false;
  let repository: ConversationHistoryRepository | null = null;

  /** Keeps the project snapshot's identity stable when nothing about it changed. */
  function sameProjects(a: readonly ProjectRecord[], b: readonly ProjectRecord[]): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      const left = a[index]!;
      const right = b[index]!;
      if (
        left.id !== right.id ||
        left.name !== right.name ||
        left.createdAt !== right.createdAt ||
        left.instructions !== right.instructions
      ) {
        return false;
      }
    }
    return true;
  }

  function emit(): void {
    snapshot = buildConversationRecords(conversationRows, messageRows, attachmentRows);
    const nextProjects = buildProjects(projectRows);
    if (!sameProjects(projectSnapshot, nextProjects)) projectSnapshot = nextProjects;
    if (repository !== null) {
      for (const record of snapshot) recordOwners.set(record, repository);
    }
    for (const listener of listeners) listener();
  }

  function refresh(): void {
    conversationRows = evolu.getQueryRows(allConversationsQuery);
    messageRows = evolu.getQueryRows(allMessagesQuery);
    projectRows = evolu.getQueryRows(allProjectsQuery);
    attachmentRows = evolu.getQueryRows(allMessageAttachmentsQuery);
    emit();
  }

  function ensureSubscribed(): void {
    if (subscribed) return;
    subscribed = true;
    unsubscribers.push(
      evolu.subscribeQuery(allConversationsQuery)(refresh),
      evolu.subscribeQuery(allMessagesQuery)(refresh),
      evolu.subscribeQuery(allProjectsQuery)(refresh),
      evolu.subscribeQuery(allMessageAttachmentsQuery)(refresh)
    );
  }

  async function storeConversation(
    conversation: Conversation,
    projectId: string | null
  ): Promise<void> {
    const values = conversationRowValues(conversation, projectId);
    await mutation((options) => evolu.upsert("conversation", values, options));
  }

  async function markAttachmentRowsDeleted(ids: readonly string[]): Promise<void> {
    await Promise.all(
      ids.map((id) =>
        mutation((options) =>
          evolu.update(
            "messageAttachment",
            { id: MessageAttachmentId.orThrow(id), isDeleted: 1 },
            options
          )
        )
      )
    );
  }

  function attachmentRowIdsFor(messageIds: readonly string[]): string[] {
    const wanted = new Set(messageIds);
    return attachmentRows
      .filter((row) => typeof row.messageId === "string" && wanted.has(row.messageId))
      .map((row) => String(row.id));
  }

  /**
   * Best-effort rollback for photo rows that already landed when a message or
   * branch write fails part-way; the original error still decides the result.
   */
  async function softDeleteAttachmentRows(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      try {
        await mutation((options) =>
          evolu.update(
            "messageAttachment",
            { id: MessageAttachmentId.orThrow(id), isDeleted: 1 },
            options
          )
        );
      } catch {
        // One refused rollback must not skip the rest.
      }
    }
  }

  async function storeMessage(message: Message): Promise<readonly string[]> {
    const values = messageRowValues(message);
    // Validate photo rows before writing either row, so an oversized photo
    // leaves no half-written message behind.
    const attachmentValues = (message.attachments ?? []).map((attachment, position) =>
      messageAttachmentRowValues(message.id, position, attachment)
    );
    await mutation((options) => evolu.upsert("message", values, options));
    const writtenAttachmentIds: string[] = [];
    try {
      for (const attachmentRow of attachmentValues) {
        await mutation((options) => evolu.upsert("messageAttachment", attachmentRow, options));
        writtenAttachmentIds.push(attachmentRow.id);
      }
    } catch (error) {
      // A photo row that was refused must not leave a text-only message that
      // looks like the photo sent, nor live rows the message will never read.
      await softDeleteAttachmentRows(writtenAttachmentIds);
      try {
        await mutation((options) =>
          evolu.update("message", { id: values.id, isDeleted: 1 }, options)
        );
      } catch {
        // If the message rollback is refused too, the error below remains the truth.
      }
      throw error;
    }
    return writtenAttachmentIds;
  }

  /**
   * Marks the row deleted. Nothing is erased.
   *
   * There is no per-conversation key to drop: the whole database is one Evolu
   * owner, derived from the Account Secret, and every page of it is encrypted
   * under that one key. So the row's ciphertext — its title, and each of its
   * messages' text — stays in this database's CRDT history and in every copy a
   * relay has already stored, and a second device keeps whatever it synced.
   *
   * Shredding one conversation would mean deriving a key per conversation,
   * writing it into the CRDT so other devices can read the rows, and rotating
   * it on delete: a new key hierarchy, envelope and device-linking flow, not a
   * change here. Destructive alternative: dropping this device's Account
   * Secret makes this device's copy unreadable, but not another device's — the
   * record is per device — and the recovery key unwraps the envelope, so it is
   * irreversible only after the envelope is deleted (possible only where a
   * locator is cached) and no device retains the secret. That is a
   * whole-workspace action, not a per-conversation delete.
   *
   * Until then the only honest claim is the one Settings makes, and the
   * repository tests hold it to that: the rows disappear from the screen and
   * stay wherever they already are.
   */
  async function softDeleteConversation(conversationId: string): Promise<void> {
    await mutation((options) =>
      evolu.update(
        "conversation",
        { id: ConversationId.orThrow(conversationId), isDeleted: 1 },
        options
      )
    );
  }

  /**
   * Writes only the named columns. Evolu resolves each column independently on
   * its hybrid timestamp, so a rename on one device and a pin on another both
   * survive; neither write clobbers the row.
   */
  async function updateConversation(
    conversationId: string,
    values: ConversationUpdate
  ): Promise<void> {
    await mutation((options) =>
      evolu.update(
        "conversation",
        { id: ConversationId.orThrow(conversationId), ...values },
        options
      )
    );
    refresh();
  }

  async function renameConversation(conversationId: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed === "") {
      throw new ConversationPersistenceError("A conversation title cannot be empty.");
    }

    let value: NonNullable<ConversationRow["title"]>;
    try {
      value = NonEmptyTrimmedString100.orThrow(trimmed);
    } catch {
      throw new ConversationPersistenceError("The conversation title is too long.");
    }
    await updateConversation(conversationId, { title: value });
  }

  async function setConversationModel(conversationId: string, model: string): Promise<void> {
    let value: NonNullable<ConversationRow["model"]>;
    try {
      value = NonEmptyTrimmedString100.orThrow(model.trim());
    } catch {
      throw new ConversationPersistenceError("The model name is not valid.");
    }
    await updateConversation(conversationId, { model: value });
  }

  async function setConversationPinned(
    conversationId: string,
    pinnedAt: string | null
  ): Promise<void> {
    let value: ConversationRow["pinnedAt"];
    try {
      value = pinnedAt === null ? null : DateIso.orThrow(pinnedAt);
    } catch {
      throw new ConversationPersistenceError("The pin time is not a valid timestamp.");
    }
    await updateConversation(conversationId, { pinnedAt: value });
  }

  async function setConversationArchived(
    conversationId: string,
    archivedAt: string | null
  ): Promise<void> {
    let value: ConversationRow["archivedAt"];
    try {
      value = archivedAt === null ? null : DateIso.orThrow(archivedAt);
    } catch {
      throw new ConversationPersistenceError("The archive time is not a valid timestamp.");
    }
    await updateConversation(conversationId, { archivedAt: value });
  }

  async function setConversationProject(
    conversationId: string,
    projectId: string | null
  ): Promise<void> {
    let value: ConversationRow["projectId"];
    try {
      // The project id is stored as given, without checking that it is live:
      // the project row may still be in flight from another device.
      value = projectId === null ? null : ProjectId.orThrow(projectId);
    } catch {
      throw new ConversationPersistenceError("The project is not valid.");
    }
    await updateConversation(conversationId, { projectId: value });
  }

  /** Trims and validates a project name for the 100-character column. */
  function projectName(name: string): NonNullable<ProjectRow["name"]> {
    const trimmed = name.trim();
    if (trimmed === "") {
      throw new ConversationPersistenceError("A project name cannot be empty.");
    }
    try {
      return NonEmptyTrimmedString100.orThrow(trimmed);
    } catch {
      throw new ConversationPersistenceError("The project name is too long.");
    }
  }

  async function createProject(name: string): Promise<string> {
    const id = createId({ randomBytes: createRandomBytes() });
    const values = projectRowValues({ id, name: projectName(name) });
    await mutation((options) => evolu.upsert("project", values, options));
    refresh();
    return id;
  }

  async function renameProject(projectId: string, name: string): Promise<void> {
    const value = projectName(name);
    await mutation((options) =>
      evolu.update("project", { id: ProjectId.orThrow(projectId), name: value }, options)
    );
    refresh();
  }

  /**
   * Trims one project's instructions for the capped column.
   *
   * `null` and text that trims to nothing both store NULL, which is also what
   * a row written before the column existed reads. Text over the cap rejects
   * instead of being shortened, so the surface can ask the reader to trim
   * rather than drop their words silently.
   */
  function projectInstructions(text: string | null): ProjectRow["instructions"] {
    const trimmed = (text ?? "").trim();
    if (trimmed === "") return null;
    if (Array.from(trimmed).length > PROJECT_INSTRUCTIONS_MAX_LENGTH) {
      throw new ConversationPersistenceError(PROJECT_INSTRUCTIONS_TOO_LONG);
    }
    return NonEmptyTrimmedString.orThrow(trimmed);
  }

  async function setProjectInstructions(projectId: string, text: string | null): Promise<void> {
    // Only the instructions column is written, like every other field update:
    // Evolu resolves each column on its own timestamp, so a rename on another
    // device and this save both survive and neither rewrites the other.
    await mutation((options) =>
      evolu.update(
        "project",
        { id: ProjectId.orThrow(projectId), instructions: projectInstructions(text) },
        options
      )
    );
    refresh();
  }

  async function deleteProject(projectId: string): Promise<void> {
    // Only the project row is written. Its conversations keep their
    // `projectId`, which resolves to no live project, so they return to the
    // ungrouped list without a per-conversation write that could partially
    // fail. An update on another device cannot resurrect the row, because a
    // mutation never clears `isDeleted`.
    await mutation((options) =>
      evolu.update("project", { id: ProjectId.orThrow(projectId), isDeleted: 1 }, options)
    );
    refresh();
  }

  repository = {
    async load() {
      if (loaded) return snapshot;
      if (loading) return loading;
      ensureSubscribed();
      loading = (async () => {
        const [conversations, messages, projects, attachments] = await Promise.all([
          evolu.loadQuery(allConversationsQuery),
          evolu.loadQuery(allMessagesQuery),
          evolu.loadQuery(allProjectsQuery),
          evolu.loadQuery(allMessageAttachmentsQuery)
        ]);
        conversationRows = conversations;
        messageRows = messages;
        projectRows = projects;
        attachmentRows = attachments;
        loaded = true;
        emit();
        return snapshot;
      })().finally(() => {
        loading = null;
      });
      return loading;
    },
    getSnapshot() {
      return snapshot;
    },
    getProjects() {
      return projectSnapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
      };
    },
    async appendMessage(conversation, message, options) {
      const existed = snapshot.some((record) => record.id === conversation.id);
      if (!existed) {
        // The first save is the conversation's birth: a project named here is
        // written with the row, never as a second write that could race it.
        await storeConversation(conversation, options?.projectId ?? null);
        try {
          await storeMessage(message);
        } catch (error) {
          // A refused message must not leave a blank conversation that can sync
          // to other devices. Best-effort rollback; the original error still
          // tells the UI not to claim the turn was saved.
          try {
            await softDeleteConversation(conversation.id);
          } catch {
            // If the rollback is refused too, the error below remains the truth.
          }
          throw error;
        }
      } else {
        await storeMessage(message);
      }
      refresh();
    },
    async branchConversation(conversation) {
      // The branch inherits its origin's project, and that filing is part of
      // this one write: the row is born where the original lives, not in the
      // ungrouped list followed by a second, racing update.
      await storeConversation(conversation, conversation.projectId ?? null);
      // Every turn and photo row this write actually stored. A failure
      // part-way through has to remove those too, or the conversation row is
      // rolled back while its earlier copies stay live and sync as orphans.
      const writtenMessageIds: string[] = [];
      const writtenAttachmentIds: string[] = [];
      try {
        // Sequential so the first refusal stops the write; order also means a
        // later device sees the conversation before any of its turns.
        for (const message of conversation.messages) {
          const attachmentIds = await storeMessage(message);
          writtenMessageIds.push(message.id);
          writtenAttachmentIds.push(...attachmentIds);
        }
      } catch (error) {
        // Best effort, in reverse order, and each rollback is independent: one
        // refused soft delete must not skip the rest. The original error stays
        // the one the caller reports.
        await softDeleteAttachmentRows([...writtenAttachmentIds].reverse());
        for (const messageId of writtenMessageIds.reverse()) {
          try {
            await mutation((options) =>
              evolu.update("message", { id: MessageId.orThrow(messageId), isDeleted: 1 }, options)
            );
          } catch {
            // If the rollback is refused too, the error below remains the truth.
          }
        }
        try {
          await softDeleteConversation(conversation.id);
        } catch {
          // If the rollback is refused too, the error below remains the truth.
        }
        refresh();
        throw error;
      }
      refresh();
    },
    async removeMessage(messageId) {
      const owner = snapshot.find((record) =>
        record.messages.some((message) => message.id === messageId)
      );
      await Promise.all([
        mutation((options) =>
          evolu.update("message", { id: MessageId.orThrow(messageId), isDeleted: 1 }, options)
        ),
        markAttachmentRowsDeleted(attachmentRowIdsFor([messageId]))
      ]);
      // Match the UI's existing behavior: removing the last message removes the
      // conversation from the list. Soft-delete the parent too so no hidden
      // empty conversation row remains in sync.
      if (owner && owner.messages.length === 1) {
        await softDeleteConversation(owner.id);
      }
      void deleteMessagePhotos([messageId]).catch(() => {});
      refresh();
    },
    async deleteConversation(conversationId) {
      await softDeleteConversation(conversationId);

      const messageIds = snapshot
        .filter((record) => record.id === conversationId)
        .flatMap((record) => record.messages.map((message) => message.id));
      await Promise.all([
        ...messageIds.map((messageId) =>
          mutation((options) =>
            evolu.update("message", { id: MessageId.orThrow(messageId), isDeleted: 1 }, options)
          )
        ),
        markAttachmentRowsDeleted(attachmentRowIdsFor(messageIds))
      ]);
      void deleteMessagePhotos(messageIds).catch(() => {});
      refresh();
    },
    renameConversation,
    setConversationModel,
    setConversationPinned,
    setConversationArchived,
    setConversationProject,
    createProject,
    renameProject,
    setProjectInstructions,
    deleteProject,
    async clearAll() {
      const conversations = snapshot.map((record) => record.id);
      const messages = snapshot.flatMap((record) => record.messages.map((message) => message.id));
      const attachmentIds = attachmentRows.map((row) => row.id);
      await Promise.all([
        ...conversations.map((conversationId) => softDeleteConversation(conversationId)),
        ...messages.map((messageId) =>
          mutation((options) =>
            evolu.update("message", { id: MessageId.orThrow(messageId), isDeleted: 1 }, options)
          )
        ),
        markAttachmentRowsDeleted(attachmentIds)
      ]);
      void clearMessagePhotos().catch(() => {});
      refresh();
    },
    dispose() {
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      listeners.clear();
    }
  };
  return repository;
}
