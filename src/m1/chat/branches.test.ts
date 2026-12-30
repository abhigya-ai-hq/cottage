import { expect, test } from "bun:test";
import { BRANCH_ROOT, branchPath, chooseBranch, hasBranchPoint } from "./branches";
import { createFork, newConversation, type Message } from "../session";

/**
 * A stored message with just enough shape for the tree. Ids and times are
 * explicit so a test states the order it is asserting.
 */
function message(id: string, createdAt: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: "conversation-1",
    role: "user",
    text: id,
    createdAt,
    deviceId: "device-a",
    status: "complete",
    ...overrides
  };
}

function ids(messages: readonly { message: Message }[]): string[] {
  return messages.map((turn) => turn.message.id);
}

test("a conversation written before branches existed is one linear path", () => {
  // Every row from an older build has no parent and no fork time.
  const messages = [
    message("u1", "2026-11-27T09:00:00.000Z", { role: "user" }),
    message("a1", "2026-11-27T09:01:00.000Z", { role: "assistant" }),
    message("u2", "2026-11-27T09:02:00.000Z", { role: "user" }),
    message("a2", "2026-11-27T09:03:00.000Z", { role: "assistant" })
  ];

  const path = branchPath(messages);

  expect(ids(path)).toEqual(["u1", "a1", "u2", "a2"]);
  // One continuation of each parent, so no branch control is offered.
  expect(path.map((turn) => turn.count)).toEqual([1, 1, 1, 1]);
});

test("a fork shows one path and defaults to the newest branch", () => {
  const messages = [
    message("u1", "2026-11-27T09:00:00.000Z"),
    message("a1", "2026-11-27T09:01:00.000Z", { role: "assistant", parentId: "u1" }),
    // The edit of the first prompt: same parent, so it is a sibling of u1.
    message("u1b", "2026-11-27T09:05:00.000Z", {
      branchAt: "2026-11-27T09:05:00.000Z"
    }),
    message("a1b", "2026-11-27T09:06:00.000Z", { role: "assistant", parentId: "u1b" })
  ];

  const path = branchPath(messages);

  expect(ids(path)).toEqual(["u1b", "a1b"]);
  expect(path[0]?.parentKey).toBe(BRANCH_ROOT);
  expect(path[0]?.index).toBe(2);
  expect(path[0]?.count).toBe(2);
  expect(path[0]?.siblings).toEqual(["u1", "u1b"]);
});

test("choosing the older sibling shows that branch's continuation", () => {
  const messages = [
    message("u1", "2026-11-27T09:00:00.000Z"),
    message("a1", "2026-11-27T09:01:00.000Z", { role: "assistant", parentId: "u1" }),
    message("u1b", "2026-11-27T09:05:00.000Z", { branchAt: "2026-11-27T09:05:00.000Z" }),
    message("a1b", "2026-11-27T09:06:00.000Z", { role: "assistant", parentId: "u1b" })
  ];

  const choice = chooseBranch({}, BRANCH_ROOT, "u1");
  const path = branchPath(messages, choice);

  expect(ids(path)).toEqual(["u1", "a1"]);
  expect(path[0]?.index).toBe(1);
  // The original keeps no fork time: it is the branch that was there first.
  expect(messages[0]?.branchAt).toBeUndefined();
});

test("a branch point deeper in the conversation only changes what follows it", () => {
  const messages = [
    message("u1", "2026-11-27T09:00:00.000Z"),
    message("a1", "2026-11-27T09:01:00.000Z", { role: "assistant", parentId: "u1" }),
    message("u2", "2026-11-27T09:02:00.000Z", { parentId: "a1" }),
    message("a2", "2026-11-27T09:03:00.000Z", { role: "assistant", parentId: "u2" }),
    message("u2b", "2026-11-27T09:04:00.000Z", {
      parentId: "a1",
      branchAt: "2026-11-27T09:04:00.000Z"
    }),
    message("a2b", "2026-11-27T09:05:00.000Z", { role: "assistant", parentId: "u2b" })
  ];

  expect(ids(branchPath(messages))).toEqual(["u1", "a1", "u2b", "a2b"]);
  expect(ids(branchPath(messages, chooseBranch({}, "a1", "u2")))).toEqual(["u1", "a1", "u2", "a2"]);
});

test("a turn whose parent is gone keeps its place after the live turn before it", () => {
  const messages = [
    message("u1", "2026-11-27T09:00:00.000Z"),
    // a1 was deleted on another device; u2 still names it.
    message("u2", "2026-11-27T09:02:00.000Z", { parentId: "a1" })
  ];

  const path = branchPath(messages);

  // The turn is not dropped and it is not offered as a second version of u1:
  // the edge it named is gone, so it continues u1 in stored order.
  expect(ids(path)).toEqual(["u1", "u2"]);
  expect(path.map((turn) => turn.count)).toEqual([1, 1]);
});

test("a parent chain that loops ends instead of hanging", () => {
  const messages = [
    message("u1", "2026-11-27T09:00:00.000Z", { parentId: "a1" }),
    message("a1", "2026-11-27T09:01:00.000Z", { parentId: "u1" })
  ];

  expect(() => branchPath(messages)).not.toThrow();
  // No row names a root, but the transcript is shown rather than left blank:
  // the oldest row starts it and the loop ends there.
  expect(ids(branchPath(messages))).toEqual(["u1", "a1"]);
});

test("a legacy reply appended by an older build still lands after its prompt", () => {
  const messages = [
    message("u1", "2026-11-27T09:00:00.000Z"),
    message("a1", "2026-11-27T09:01:00.000Z", { role: "assistant", parentId: "u1" }),
    // Written by a client that predates the column: no parent, no fork time.
    message("u2", "2026-11-27T09:02:00.000Z")
  ];

  // It continues the turn stored before it, which is the transcript that
  // client displayed.
  expect(ids(branchPath(messages))).toEqual(["u1", "a1", "u2"]);
});

test("the reader's choice survives a sibling that does not exist", () => {
  const messages = [message("u1", "2026-11-27T09:00:00.000Z")];

  expect(ids(branchPath(messages, { [BRANCH_ROOT]: "deleted-message" }))).toEqual(["u1"]);
});

test("the newest fork sorts last even when the editing device's clock is behind", () => {
  const conversation = newConversation("gpt-oss-120b", "Clock skew");
  const fromTheFuture = "2099-01-01T00:00:00.000Z";
  const u1 = message("u1", "2026-11-27T09:00:00.000Z", { conversationId: conversation.id });
  const a1 = message("a1", "2026-11-27T09:01:00.000Z", {
    role: "assistant",
    parentId: "u1",
    conversationId: conversation.id
  });
  // The row being edited came from a device whose clock is ahead of this one.
  const u2 = message("u2", fromTheFuture, {
    parentId: "a1",
    conversationId: conversation.id
  });

  const fork = createFork(
    conversation,
    [u1, a1, u2],
    {
      role: "user",
      text: "edited prompt",
      deviceId: "behind-device",
      parentId: "a1"
    },
    new Date("2026-12-01T00:00:00.000Z")
  );

  const path = branchPath([u1, a1, u2, fork]);

  // The fork is the newest sibling and the default branch. A wall-clock
  // `branchAt` would put it before u2, and a reload would show the edit as
  // reverted.
  expect(ids(path)).toEqual(["u1", "a1", fork.id]);
  expect(path[2]?.index).toBe(2);
  expect(path[2]?.count).toBe(2);
  expect(ids(branchPath([u1, a1, u2, fork], chooseBranch({}, "a1", "u2")))).toEqual([
    "u1",
    "a1",
    "u2"
  ]);
});

test("choosing the sibling already on screen keeps the same object", () => {
  const choice = chooseBranch({}, BRANCH_ROOT, "u2");

  expect(chooseBranch(choice, BRANCH_ROOT, "u2")).toBe(choice);
  expect(chooseBranch(choice, BRANCH_ROOT, "u1")).not.toBe(choice);
});

test("hasBranchPoint reads the same buckets as the walk", () => {
  const u1 = message("u1", "2026-01-01T10:00:00.000Z");
  const a1 = message("a1", "2026-01-01T10:00:01.000Z", { role: "assistant" });
  const u2 = message("u2", "2026-01-01T10:05:00.000Z", { parentId: "a1" });
  const fork = message("u3", "2026-01-01T10:06:00.000Z", {
    parentId: "a1",
    branchAt: "2026-01-01T10:06:00.000Z"
  });

  expect(hasBranchPoint([u1, a1, u2])).toBe(false);
  expect(hasBranchPoint([u1, a1, u2, fork])).toBe(true);
  // A `branchAt` whose sibling is gone is not a group: the header must not
  // open an empty panel for it.
  expect(hasBranchPoint([u1, a1, fork])).toBe(false);
  expect(hasBranchPoint([])).toBe(false);
});
