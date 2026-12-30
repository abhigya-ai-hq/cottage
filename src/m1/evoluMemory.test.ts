import { expect, test } from "bun:test";
import { createId, createRandomBytes } from "@evolu/common";
import { MemoryPersistenceError, createEvoluMemoryRepository } from "./evoluMemory";
import { MEMORY_COUNT_MAX, MEMORY_TEXT_MAX } from "./memory/types";
import type { M1Evolu } from "./evoluSchema";

type Row = Record<string, unknown>;
type Tables = { memory: Row[] };

function newId(): string {
  return createId({ randomBytes: createRandomBytes() });
}

function createFakeEvolu(initial: { memories?: Row[] } = {}): {
  evolu: M1Evolu;
  tables: Tables;
  writes: { upserts: Row[]; updates: Row[] };
  failNextWrite: () => void;
  holdWrites: (hold: boolean) => void;
  releaseWrites: () => void;
  loads: () => number;
} {
  const tables: Tables = { memory: [...(initial.memories ?? [])] };
  const writes = { upserts: [] as Row[], updates: [] as Row[] };
  let failNext = false;
  let loadCount = 0;
  let tick = 0;
  let hold = false;
  const held: Array<() => void> = [];

  function nextCreatedAt(): string {
    tick += 1;
    return new Date(Date.UTC(2026, 11, 1, 10, 0, tick)).toISOString();
  }

  const evolu = {
    upsert(
      table: "memory",
      values: Row,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      writes.upserts.push({ ...values });
      if (failNext) {
        failNext = false;
        options?.onError?.(new Error("refused"));
        return { id: values.id };
      }
      const commit = () => {
        tables[table].push({
          ...values,
          createdAt: values.createdAt ?? nextCreatedAt(),
          updatedAt: null,
          isDeleted: 0,
          ownerId: "owner"
        });
        options?.onSuccess?.();
      };
      if (hold) held.push(commit);
      else commit();
      return { id: values.id };
    },
    update(
      table: "memory",
      values: Row,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      writes.updates.push({ ...values });
      if (failNext) {
        failNext = false;
        options?.onError?.(new Error("refused"));
        return { id: values.id };
      }
      const row = tables[table].find((item) => item.id === values.id);
      if (!row) {
        options?.onError?.(new Error("missing"));
        return { id: values.id };
      }
      Object.assign(row, values);
      options?.onSuccess?.();
      return { id: values.id };
    },
    async loadQuery() {
      loadCount += 1;
      return tables.memory;
    },
    getQueryRows() {
      return tables.memory;
    },
    subscribeQuery() {
      return () => () => {};
    }
  } as unknown as M1Evolu;

  return {
    evolu,
    tables,
    writes,
    failNextWrite: () => {
      failNext = true;
    },
    holdWrites: (value) => {
      hold = value;
    },
    releaseWrites: () => {
      for (const run of held.splice(0)) run();
    },
    loads: () => loadCount
  };
}

function seedRow(overrides: Row = {}): Row {
  return {
    id: newId(),
    text: "Prefers dark mode",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null,
    isDeleted: 0,
    ownerId: "owner",
    ...overrides
  };
}

test("load is idempotent, maps rows, and notifies subscribers on writes", async () => {
  const first = seedRow({ id: newId(), text: "Lives in Lisbon" });
  const deleted = seedRow({ id: newId(), text: "Gone", isDeleted: 1 });
  const { evolu, loads } = createFakeEvolu({ memories: [first, deleted] });
  const repository = createEvoluMemoryRepository(evolu);

  const loaded = await repository.load();
  expect(loaded.map((memory) => memory.text)).toEqual(["Lives in Lisbon"]);
  expect(await repository.load()).toBe(loaded);
  expect(loads()).toBe(1);

  let notifications = 0;
  const unsubscribe = repository.subscribe(() => {
    notifications += 1;
  });
  const id = await repository.create("Prefers tea");
  expect(notifications).toBe(1);
  expect(repository.getSnapshot().map((memory) => memory.text)).toEqual([
    "Prefers tea",
    "Lives in Lisbon"
  ]);
  expect(repository.getSnapshot()[0]?.id).toBe(id);

  unsubscribe();
  await repository.create("Another fact");
  expect(notifications).toBe(1);

  repository.dispose();
});

test("create normalises text and stores optional provenance", async () => {
  const { evolu, tables, writes } = createFakeEvolu();
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  const plain = await repository.create("  Works   from\n home  ");
  const conversationId = newId();
  const messageId = newId();
  const sourced = await repository.create("Has a cat", {
    conversationId,
    messageId
  });

  const snapshot = repository.getSnapshot();
  expect(snapshot.map((memory) => memory.id)).toContain(plain);
  expect(snapshot.find((memory) => memory.id === plain)).toMatchObject({
    text: "Works from home",
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  });
  expect(snapshot.find((memory) => memory.id === sourced)).toMatchObject({
    text: "Has a cat",
    sourceConversationId: conversationId,
    sourceMessageId: messageId
  });
  expect(tables.memory).toHaveLength(2);
  // The write carries only the five memory columns; timestamps are Evolu's.
  expect(Object.keys(writes.upserts[0] ?? {}).sort()).toEqual([
    "id",
    "lastUsedAt",
    "sourceConversationId",
    "sourceMessageId",
    "text"
  ]);

  repository.dispose();
});

test("create enforces text and count caps without echoing memory text", async () => {
  const { evolu, tables, failNextWrite } = createFakeEvolu();
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  const longest = "x".repeat(MEMORY_TEXT_MAX);
  await repository.create(longest);
  expect(repository.getSnapshot()[0]?.text).toBe(longest);

  const overCapText = "secret ".repeat(200);
  const overCap = await repository.create(overCapText).catch((error) => error);
  expect(overCap).toBeInstanceOf(MemoryPersistenceError);
  expect((overCap as Error).message).not.toContain("secret");

  const blankText = "   ";
  const blank = await repository.create(blankText).catch((error) => error);
  expect(blank).toBeInstanceOf(MemoryPersistenceError);
  expect(tables.memory).toHaveLength(1);

  failNextWrite();
  const refusedText = "Sensitive fact";
  const refused = await repository.create(refusedText).catch((error) => error);
  expect(refused).toBeInstanceOf(MemoryPersistenceError);
  expect((refused as Error).message).not.toContain(refusedText);
  expect(repository.getSnapshot().map((memory) => memory.text)).toEqual([longest]);
  expect(tables.memory).toHaveLength(1);

  repository.dispose();
});

test("create refuses a new memory once the live count is at the cap", async () => {
  const rows = Array.from({ length: MEMORY_COUNT_MAX }, (_, index) =>
    seedRow({
      id: newId(),
      text: `Fact ${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    })
  );
  const { evolu, tables } = createFakeEvolu({ memories: rows });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();
  expect(repository.getSnapshot()).toHaveLength(MEMORY_COUNT_MAX);

  await expect(repository.create("One too many")).rejects.toBeInstanceOf(MemoryPersistenceError);
  expect(tables.memory).toHaveLength(MEMORY_COUNT_MAX);

  // A soft-deleted row does not count against the live cap.
  await repository.remove(rows[0]!.id as string);
  expect(repository.getSnapshot()).toHaveLength(MEMORY_COUNT_MAX - 1);
  await repository.create("Room now");
  expect(repository.getSnapshot()).toHaveLength(MEMORY_COUNT_MAX);

  repository.dispose();
});

test("concurrent creates cannot race past the live memory cap", async () => {
  const rows = Array.from({ length: MEMORY_COUNT_MAX - 1 }, (_, index) =>
    seedRow({
      id: newId(),
      text: `Fact ${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    })
  );
  const { evolu, tables, holdWrites, releaseWrites } = createFakeEvolu({ memories: rows });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();
  expect(repository.getSnapshot()).toHaveLength(MEMORY_COUNT_MAX - 1);

  holdWrites(true);
  const first = repository.create("First in flight");
  const second = repository.create("Second in flight");
  await expect(second).rejects.toBeInstanceOf(MemoryPersistenceError);
  expect(tables.memory).toHaveLength(MEMORY_COUNT_MAX - 1);

  releaseWrites();
  holdWrites(false);
  expect(typeof (await first)).toBe("string");
  expect(repository.getSnapshot()).toHaveLength(MEMORY_COUNT_MAX);
  expect(tables.memory).toHaveLength(MEMORY_COUNT_MAX);

  // Once the slot is filled, another create still refuses.
  await expect(repository.create("Third")).rejects.toBeInstanceOf(MemoryPersistenceError);
  expect(tables.memory).toHaveLength(MEMORY_COUNT_MAX);

  repository.dispose();
});

test("concurrent creates that fit under the cap both persist", async () => {
  const rows = Array.from({ length: MEMORY_COUNT_MAX - 2 }, (_, index) =>
    seedRow({
      id: newId(),
      text: `Fact ${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    })
  );
  const { evolu, tables, holdWrites, releaseWrites } = createFakeEvolu({ memories: rows });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  holdWrites(true);
  const first = repository.create("First in flight");
  const second = repository.create("Second in flight");
  releaseWrites();
  holdWrites(false);
  await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  expect(repository.getSnapshot()).toHaveLength(MEMORY_COUNT_MAX);
  expect(tables.memory).toHaveLength(MEMORY_COUNT_MAX);

  repository.dispose();
});

test("update writes only the text column and refuses missing or deleted ids", async () => {
  const id = newId();
  const conversationId = newId();
  const { evolu, tables, writes, failNextWrite } = createFakeEvolu({
    memories: [
      seedRow({
        id,
        text: "Old fact",
        lastUsedAt: "2026-12-01T11:00:00.000Z",
        sourceConversationId: conversationId
      }),
      seedRow({ id: newId(), text: "Deleted fact", isDeleted: 1 })
    ]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  await repository.update(id, "  New   fact  ");
  const updated = repository.getSnapshot().find((memory) => memory.id === id);
  expect(updated?.text).toBe("New fact");
  expect(updated).toMatchObject({
    lastUsedAt: "2026-12-01T11:00:00.000Z",
    sourceConversationId: conversationId
  });
  expect(Object.keys(writes.updates[0] ?? {}).sort()).toEqual(["id", "text"]);
  expect(tables.memory[0]).toMatchObject({
    text: "New fact",
    lastUsedAt: "2026-12-01T11:00:00.000Z",
    sourceConversationId: conversationId
  });

  await expect(repository.update("not-a-live-id", "x")).rejects.toBeInstanceOf(
    MemoryPersistenceError
  );
  const deletedId = tables.memory[1]!.id as string;
  await expect(repository.update(deletedId, "x")).rejects.toBeInstanceOf(MemoryPersistenceError);
  await expect(repository.update(id, "   ")).rejects.toBeInstanceOf(MemoryPersistenceError);
  const longText = "y".repeat(MEMORY_TEXT_MAX + 1);
  const longRefusal = await repository.update(id, longText).catch((error) => error);
  expect(longRefusal).toBeInstanceOf(MemoryPersistenceError);
  expect((longRefusal as Error).message).not.toContain(longText);
  expect(repository.getSnapshot().find((memory) => memory.id === id)?.text).toBe("New fact");

  failNextWrite();
  await expect(repository.update(id, "Refused fact")).rejects.toBeInstanceOf(
    MemoryPersistenceError
  );
  expect(repository.getSnapshot().find((memory) => memory.id === id)?.text).toBe("New fact");

  repository.dispose();
});

test("remove and clear soft-delete rows and drop them from the snapshot", async () => {
  const first = newId();
  const second = newId();
  const third = newId();
  const { evolu, tables } = createFakeEvolu({
    memories: [
      seedRow({ id: first, text: "First", createdAt: "2026-12-01T10:00:00.000Z" }),
      seedRow({ id: second, text: "Second", createdAt: "2026-12-01T11:00:00.000Z" }),
      seedRow({ id: third, text: "Third", createdAt: "2026-12-01T12:00:00.000Z" })
    ]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  await repository.remove(second);
  expect(repository.getSnapshot().map((memory) => memory.id)).toEqual([third, first]);
  expect(tables.memory.find((row) => row.id === second)?.isDeleted).toBe(1);
  await expect(repository.remove(second)).rejects.toBeInstanceOf(MemoryPersistenceError);

  await repository.clear();
  expect(repository.getSnapshot()).toEqual([]);
  expect(tables.memory.every((row) => row.isDeleted === 1)).toBe(true);

  repository.dispose();
});

test("replaceProfile creates one row, consolidates legacy rows, and no-ops when unchanged", async () => {
  const { evolu, writes } = createFakeEvolu();
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  expect(repository.getSnapshot()).toEqual([]);
  await repository.replaceProfile("  You live   in Lisbon.\nYou build a dinghy. ");
  expect(repository.getSnapshot()).toHaveLength(1);
  const created = repository.getSnapshot()[0]!;
  expect(created.text).toBe("You live in Lisbon. You build a dinghy.");
  expect(writes.upserts).toHaveLength(1);

  // Saving the same single row again writes nothing.
  const upsertsBefore = writes.upserts.length;
  const updatesBefore = writes.updates.length;
  await repository.replaceProfile("You live in Lisbon. You build a dinghy.");
  expect(writes.upserts).toHaveLength(upsertsBefore);
  expect(writes.updates).toHaveLength(updatesBefore);

  repository.dispose();
});

test("replaceProfile updates the newest legacy row and soft-deletes the others", async () => {
  const newest = newId();
  const older = newId();
  const oldest = newId();
  const { evolu, tables, writes } = createFakeEvolu({
    memories: [
      seedRow({ id: older, text: "Old fact", createdAt: "2026-11-30T10:00:00.000Z" }),
      seedRow({ id: oldest, text: "Oldest fact", createdAt: "2026-11-29T10:00:00.000Z" }),
      seedRow({ id: newest, text: "Newest fact", createdAt: "2026-12-01T10:00:00.000Z" })
    ]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();
  expect(repository.getSnapshot().map((memory) => memory.id)).toEqual([newest, older, oldest]);

  const profile = "You live in Lisbon. You prefer concise replies.";
  await repository.replaceProfile(profile);

  expect(repository.getSnapshot()).toHaveLength(1);
  expect(repository.getSnapshot()[0]).toMatchObject({ id: newest, text: profile });
  expect(tables.memory.find((row) => row.id === newest)).toMatchObject({
    text: profile,
    isDeleted: 0
  });
  expect(tables.memory.find((row) => row.id === older)?.isDeleted).toBe(1);
  expect(tables.memory.find((row) => row.id === oldest)?.isDeleted).toBe(1);
  expect(writes.upserts).toHaveLength(0);
  expect(writes.updates.map((values) => Object.keys(values).sort())).toEqual([
    ["id", "text"],
    ["id", "isDeleted"],
    ["id", "isDeleted"]
  ]);

  repository.dispose();
});

test("replaceProfile can rewrite a full table without creating a row", async () => {
  const rows = Array.from({ length: MEMORY_COUNT_MAX }, (_, index) =>
    seedRow({
      id: newId(),
      text: `Fact ${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    })
  );
  const { evolu, tables, writes } = createFakeEvolu({ memories: rows });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();
  expect(repository.getSnapshot()).toHaveLength(MEMORY_COUNT_MAX);

  await repository.replaceProfile("You prefer tea.");
  expect(repository.getSnapshot()).toEqual([
    expect.objectContaining({ id: rows[rows.length - 1]!.id as string, text: "You prefer tea." })
  ]);
  expect(tables.memory.filter((row) => row.isDeleted !== 1)).toHaveLength(1);
  expect(writes.upserts).toHaveLength(0);

  repository.dispose();
});

test("replaceProfile refuses invalid text and failed writes without echoing memory text", async () => {
  const existing = newId();
  const { evolu, tables, failNextWrite } = createFakeEvolu({
    memories: [seedRow({ id: existing, text: "Current profile." })]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  const blank = await repository.replaceProfile("   \n\t ").catch((error) => error);
  expect(blank).toBeInstanceOf(MemoryPersistenceError);

  const longText = `Secret profile ${"x".repeat(MEMORY_TEXT_MAX)}`;
  const overCap = await repository.replaceProfile(longText).catch((error) => error);
  expect(overCap).toBeInstanceOf(MemoryPersistenceError);
  expect((overCap as Error).message).not.toContain("Secret profile");

  failNextWrite();
  const refused = await repository
    .replaceProfile("Refused secret profile.")
    .catch((error) => error);
  expect(refused).toBeInstanceOf(MemoryPersistenceError);
  expect((refused as Error).message).not.toContain("Refused secret profile");
  expect(repository.getSnapshot()).toMatchObject([{ id: existing, text: "Current profile." }]);

  // A single live row stays untouched on refusal and no extra rows appear.
  expect(tables.memory).toHaveLength(1);

  repository.dispose();
});

test("replaceProfile failure while deleting a legacy row still keeps the new profile row", async () => {
  const newest = newId();
  const older = newId();
  const { evolu, tables } = createFakeEvolu({
    memories: [
      seedRow({ id: older, text: "Old fact", createdAt: "2026-11-30T10:00:00.000Z" }),
      seedRow({ id: newest, text: "Newest fact", createdAt: "2026-12-01T10:00:00.000Z" })
    ]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  // Make only the soft-delete of the legacy row fail.
  const originalUpdate = evolu.update.bind(evolu);
  let calls = 0;
  (evolu as unknown as { update: typeof evolu.update }).update = (table, values, options) => {
    calls += 1;
    if (calls === 2) {
      (options as { onError?: (error: unknown) => void } | undefined)?.onError?.(
        new Error("refused")
      );
      return { id: values.id } as ReturnType<typeof evolu.update>;
    }
    return originalUpdate(table, values, options);
  };

  const refusal = await repository.replaceProfile("Merged profile.").catch((error) => error);
  expect(refusal).toBeInstanceOf(MemoryPersistenceError);
  expect(repository.getSnapshot().map((memory) => memory.text)).toEqual([
    "Merged profile.",
    "Old fact"
  ]);
  expect(tables.memory.find((row) => row.id === newest)?.text).toBe("Merged profile.");
  expect(tables.memory.find((row) => row.id === older)?.isDeleted).toBe(0);

  repository.dispose();
});

test("markUsed updates stale or unset lastUsedAt once and skips fresh ids", async () => {
  const fresh = newId();
  const stale = newId();
  const unset = newId();
  const deleted = newId();
  const now = Date.now();
  const freshAt = new Date(now - 10 * 60_000).toISOString();
  const staleAt = new Date(now - 2 * 60 * 60_000).toISOString();
  const { evolu, tables, writes } = createFakeEvolu({
    memories: [
      seedRow({ id: fresh, text: "Fresh", lastUsedAt: freshAt }),
      seedRow({ id: stale, text: "Stale", lastUsedAt: staleAt }),
      seedRow({ id: unset, text: "Unset", lastUsedAt: null }),
      seedRow({ id: deleted, text: "Deleted", lastUsedAt: null, isDeleted: 1 })
    ]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  await repository.markUsed([fresh, stale, unset, deleted, "unknown-id"]);
  expect(writes.updates).toHaveLength(2);
  expect(writes.updates.map((values) => Object.keys(values).sort())).toEqual([
    ["id", "lastUsedAt"],
    ["id", "lastUsedAt"]
  ]);
  const snapshot = repository.getSnapshot();
  expect(snapshot.find((memory) => memory.id === fresh)?.lastUsedAt).toBe(freshAt);
  expect(snapshot.find((memory) => memory.id === stale)?.lastUsedAt).not.toBe(staleAt);
  expect(snapshot.find((memory) => memory.id === unset)?.lastUsedAt).not.toBeNull();
  expect(tables.memory.find((row) => row.id === deleted)?.lastUsedAt).toBeNull();

  // A second mark inside the one-hour window writes nothing.
  const updatesBefore = writes.updates.length;
  await repository.markUsed([fresh, stale, unset]);
  expect(writes.updates).toHaveLength(updatesBefore);

  repository.dispose();
});

test("markUsed treats exactly one hour as fresh and one millisecond older as stale", async () => {
  const fixedNow = 1_800_000_000_000;
  const boundaryId = newId();
  const olderId = newId();
  const boundaryAt = new Date(fixedNow - 60 * 60 * 1000).toISOString();
  const olderAt = new Date(fixedNow - 60 * 60 * 1000 - 1).toISOString();
  const { evolu, writes } = createFakeEvolu({
    memories: [
      seedRow({ id: boundaryId, text: "Boundary", lastUsedAt: boundaryAt }),
      seedRow({ id: olderId, text: "Older", lastUsedAt: olderAt })
    ]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  const originalNow = Date.now;
  Date.now = () => fixedNow;
  try {
    await repository.markUsed([boundaryId, olderId]);
  } finally {
    Date.now = originalNow;
  }

  expect(writes.updates).toHaveLength(1);
  expect(String(writes.updates[0]?.id)).toBe(olderId);
  expect(repository.getSnapshot().find((memory) => memory.id === boundaryId)?.lastUsedAt).toBe(
    boundaryAt
  );
  expect(repository.getSnapshot().find((memory) => memory.id === olderId)?.lastUsedAt).not.toBe(
    olderAt
  );

  repository.dispose();
});

test("markUsed swallows a refused write and never throws", async () => {
  const id = newId();
  const { evolu, failNextWrite } = createFakeEvolu({
    memories: [seedRow({ id, text: "Fact", lastUsedAt: null })]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  failNextWrite();
  await expect(repository.markUsed([id])).resolves.toBeUndefined();
  expect(repository.getSnapshot()[0]?.lastUsedAt).toBeNull();

  repository.dispose();
});

test("snapshot identity is stable between emits and ordered newest first", async () => {
  const a = newId();
  const b = newId();
  const older = newId();
  const { evolu } = createFakeEvolu({
    memories: [
      seedRow({ id: b, text: "B", createdAt: "2026-12-02T10:00:00.000Z" }),
      seedRow({ id: older, text: "Older", createdAt: "2026-11-30T10:00:00.000Z" }),
      seedRow({ id: a, text: "A", createdAt: "2026-12-02T10:00:00.000Z" })
    ]
  });
  const repository = createEvoluMemoryRepository(evolu);
  await repository.load();

  const first = repository.getSnapshot();
  expect(first.map((memory) => memory.id)).toEqual(
    [a, b].sort((x, y) => x.localeCompare(y)).concat(older)
  );
  expect(repository.getSnapshot()).toBe(first);

  // A refresh with no effective change keeps the same snapshot reference.
  const again = await repository.load();
  expect(again).toBe(first);
  expect(repository.getSnapshot()).toBe(first);

  await repository.create("Newest");
  expect(repository.getSnapshot()).not.toBe(first);

  repository.dispose();
});
