import { expect, test } from "bun:test";
import type { ConversationRecord, ProjectRecord } from "../conversationStore";
import {
  partitionConversationsByArchive,
  partitionConversationsByPin,
  partitionConversationsByProject
} from "./dateGroups";

function iso(year: number, monthIndex: number, day: number, hours = 12, minutes = 0): string {
  return new Date(year, monthIndex, day, hours, minutes).toISOString();
}

function record(id: string, createdAt: string, messageAt?: string): ConversationRecord {
  return {
    id,
    title: id,
    model: "gpt-oss-120b",
    createdAt,
    messages:
      messageAt === undefined
        ? []
        : [
            {
              id: `${id}-message`,
              conversationId: id,
              role: "user",
              text: id,
              createdAt: messageAt,
              deviceId: "device-1",
              status: "complete"
            }
          ]
  };
}

test("partitions pinned rows by pin time descending and preserves the rest", () => {
  const a = record("a", iso(2026, 10, 30, 8, 0));
  const b = record("b", iso(2026, 10, 30, 9, 0));
  const c = record("c", iso(2026, 10, 30, 10, 0));
  const olderPin = { ...a, pinnedAt: iso(2026, 10, 28, 9, 0) };
  const newerPin = { ...b, pinnedAt: iso(2026, 10, 30, 11, 0) };

  const { pinned, unpinned } = partitionConversationsByPin([olderPin, c, newerPin]);

  expect(pinned.map((entry) => entry.id)).toEqual(["b", "a"]);
  expect(unpinned.map((entry) => entry.id)).toEqual(["c"]);
});

test("pinned rows with the same or an invalid pin time have a stable order", () => {
  const same = "2026-11-30T10:00:00.000Z";
  const first = { ...record("first", iso(2026, 10, 30, 8, 0)), pinnedAt: same };
  const second = { ...record("second", iso(2026, 10, 30, 9, 0)), pinnedAt: same };
  const broken = { ...record("broken", iso(2026, 10, 30, 10, 0)), pinnedAt: "not-a-date" };

  const { pinned } = partitionConversationsByPin([second, broken, first]);

  expect(pinned.map((entry) => entry.id)).toEqual(["first", "second", "broken"]);
});

test("an empty list has no pinned rows", () => {
  expect(partitionConversationsByPin([])).toEqual({ pinned: [], unpinned: [] });
});

test("partitions archived rows out of the live list, newest archive first", () => {
  const live = record("live", iso(2026, 10, 30, 9, 0));
  const older = {
    ...record("older", iso(2026, 10, 30, 8, 0)),
    archivedAt: iso(2026, 10, 28, 9, 0)
  };
  const newer = {
    ...record("newer", iso(2026, 10, 30, 10, 0)),
    archivedAt: iso(2026, 10, 30, 11, 0)
  };

  const { active, archived } = partitionConversationsByArchive([older, live, newer]);

  expect(active.map((entry) => entry.id)).toEqual(["live"]);
  expect(archived.map((entry) => entry.id)).toEqual(["newer", "older"]);
});

test("archive wins over pin and unarchiving restores the pin time", () => {
  const pinned = {
    ...record("pinned", iso(2026, 10, 30, 9, 0)),
    pinnedAt: iso(2026, 10, 30, 10, 0)
  };
  const archivedPinned = {
    ...record("archived-pinned", iso(2026, 10, 30, 8, 0)),
    pinnedAt: iso(2026, 10, 30, 9, 30),
    archivedAt: iso(2026, 10, 30, 11, 0)
  };

  const { active, archived } = partitionConversationsByArchive([pinned, archivedPinned]);
  expect(active.map((entry) => entry.id)).toEqual(["pinned"]);
  expect(archived.map((entry) => entry.id)).toEqual(["archived-pinned"]);

  // The archived row keeps its pin time, so it returns to Pinned when restored.
  const restored = { ...archived[0]!, archivedAt: null };
  const { pinned: afterRestore } = partitionConversationsByPin(
    partitionConversationsByArchive([pinned, restored]).active
  );
  expect(afterRestore.map((entry) => entry.id)).toEqual(["pinned", "archived-pinned"]);
});

test("a malformed archive time stays archived and sorts last", () => {
  const valid = {
    ...record("valid", iso(2026, 10, 30, 9, 0)),
    archivedAt: iso(2026, 10, 30, 10, 0)
  };
  const malformed = { ...record("malformed", iso(2026, 10, 30, 8, 0)), archivedAt: "not-a-date" };

  const { active, archived } = partitionConversationsByArchive([malformed, valid]);

  expect(active).toEqual([]);
  expect(archived.map((entry) => entry.id)).toEqual(["valid", "malformed"]);
});

test("an empty list has no archived rows", () => {
  expect(partitionConversationsByArchive([])).toEqual({ active: [], archived: [] });
});

function project(id: string, createdAt = iso(2026, 10, 30, 9, 0)): ProjectRecord {
  return { id, name: id, createdAt, instructions: null };
}

function assigned(recordValue: ConversationRecord, projectId: string): ConversationRecord {
  return { ...recordValue, projectId };
}

test("files rows into their projects and leaves the rest ungrouped", () => {
  const pilot = project("pilot");
  const renewal = project("renewal");
  const a = assigned(record("a", iso(2026, 10, 30, 9, 0)), "pilot");
  const b = assigned(record("b", iso(2026, 10, 30, 8, 0)), "renewal");
  const loose = record("loose", iso(2026, 10, 30, 7, 0));

  const { projects, ungrouped } = partitionConversationsByProject([a, loose, b], [pilot, renewal]);

  // The caller's project order is preserved; rows keep the order they arrived
  // in, so the activity order inside a project is unchanged.
  expect(projects.map((group) => group.project.id)).toEqual(["pilot", "renewal"]);
  expect(projects.map((group) => group.records.map((entry) => entry.id))).toEqual([["a"], ["b"]]);
  expect(ungrouped.map((entry) => entry.id)).toEqual(["loose"]);
});

test("a project with no conversations is kept so the section can say it is empty", () => {
  const empty = project("empty");
  const live = assigned(record("live", iso(2026, 10, 30, 9, 0)), "other");

  const { projects, ungrouped } = partitionConversationsByProject([live], [empty]);

  expect(projects).toHaveLength(1);
  expect(projects[0]?.project.id).toBe("empty");
  expect(projects[0]?.records).toEqual([]);
  // A projectId that names no live project is not a project: the row still has
  // to be openable, so it falls through to the flat list.
  expect(ungrouped.map((entry) => entry.id)).toEqual(["live"]);
});

test("no projects means every row is ungrouped", () => {
  const rows = [assigned(record("a", iso(2026, 10, 30, 9, 0)), "gone")];
  expect(partitionConversationsByProject(rows, [])).toEqual({ projects: [], ungrouped: rows });
  expect(partitionConversationsByProject([], [project("p")])).toEqual({
    projects: [{ project: project("p"), records: [] }],
    ungrouped: []
  });
});

test("archive beats pin, pin beats project, project beats the main list", () => {
  const pilot = project("pilot");
  const visibility = (id: string, activity: string) => record(id, activity);

  const loose = visibility("loose", iso(2026, 10, 30, 9, 0));
  const inProject = assigned(visibility("in-project", iso(2026, 10, 30, 9, 0)), "pilot");
  const pinnedInProject = {
    ...assigned(visibility("pinned-in-project", iso(2026, 10, 30, 8, 0)), "pilot"),
    pinnedAt: iso(2026, 10, 30, 8, 30)
  };
  const archivedInProject = {
    ...assigned(visibility("archived-in-project", iso(2026, 10, 30, 7, 0)), "pilot"),
    archivedAt: iso(2026, 10, 30, 10, 0)
  };
  const pinnedArchived = {
    ...assigned(visibility("pinned-archived", iso(2026, 10, 30, 6, 0)), "pilot"),
    pinnedAt: iso(2026, 10, 30, 6, 30),
    archivedAt: iso(2026, 10, 30, 11, 0)
  };

  const all = [loose, inProject, pinnedInProject, archivedInProject, pinnedArchived];

  const { active, archived } = partitionConversationsByArchive(all);
  expect(archived.map((entry) => entry.id)).toEqual(["pinned-archived", "archived-in-project"]);

  const { pinned, unpinned } = partitionConversationsByPin(active);
  expect(pinned.map((entry) => entry.id)).toEqual(["pinned-in-project"]);

  const { projects, ungrouped } = partitionConversationsByProject(unpinned, [pilot]);
  expect(projects[0]?.records.map((entry) => entry.id)).toEqual(["in-project"]);

  // The ungrouped rows keep the repository order as one flat list.
  expect(ungrouped.map((entry) => entry.id)).toEqual(["loose"]);

  // Every row renders in exactly one place, and the union is the whole input.
  const sections = [
    pinned.map((entry) => entry.id),
    projects.flatMap((group) => group.records.map((entry) => entry.id)),
    ungrouped.map((entry) => entry.id),
    archived.map((entry) => entry.id)
  ];
  expect(sections).toEqual([
    ["pinned-in-project"],
    ["in-project"],
    ["loose"],
    ["pinned-archived", "archived-in-project"]
  ]);
  expect(sections.flat().sort()).toEqual(all.map((entry) => entry.id).sort());
});

test("unpinning and unarchiving return a row to its project", () => {
  const pilot = project("pilot");
  const row = {
    ...assigned(record("row", iso(2026, 10, 30, 9, 0)), "pilot"),
    pinnedAt: iso(2026, 10, 30, 9, 30),
    archivedAt: iso(2026, 10, 30, 10, 0)
  };

  // Archived: pinned section and projects are both empty.
  const archived = partitionConversationsByArchive([row]);
  expect(partitionConversationsByPin(archived.active).pinned).toEqual([]);

  // Restored: the pin wins over the project.
  const restored = { ...row, archivedAt: null };
  const { pinned, unpinned } = partitionConversationsByPin([restored]);
  expect(pinned.map((entry) => entry.id)).toEqual(["row"]);
  expect(partitionConversationsByProject(unpinned, [pilot]).projects[0]?.records).toEqual([]);

  // Unpinned: the project owns it again.
  const unpinnedRow = { ...restored, pinnedAt: null };
  const { unpinned: live } = partitionConversationsByPin([unpinnedRow]);
  expect(
    partitionConversationsByProject(live, [pilot]).projects[0]?.records.map((entry) => entry.id)
  ).toEqual(["row"]);
});
