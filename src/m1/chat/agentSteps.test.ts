import { expect, test } from "bun:test";
import type { ToolCallRow } from "../evoluSchema";
import {
  assignOrphanRows,
  mergeTraceRows,
  traceSteps,
  type TraceTurnMessage
} from "./agentSteps";

const FIRST = "2026-12-07T09:14:02.000Z";
const SECOND = "2026-12-07T09:14:03.000Z";

function row(overrides: Record<string, unknown> = {}): ToolCallRow {
  return {
    id: "tool-1",
    conversationId: "conversation-a",
    messageId: "message-1",
    name: "read",
    status: "completed",
    input: { path: "notes.md" },
    output: "ok",
    startedAt: FIRST,
    isDeleted: null,
    ...overrides
  } as unknown as ToolCallRow;
}

test("a row maps to one step, keeping null arguments and results", () => {
  const steps = traceSteps([
    row({ id: "tool-a", name: "bash", status: "failed", input: null, output: null })
  ]);

  expect(steps).toEqual([
    {
      id: "tool-a",
      name: "bash",
      status: "failed",
      input: null,
      output: null,
      startedAt: FIRST
    }
  ]);
});

test("a row missing a required field, or naming an unknown status, is skipped", () => {
  const steps = traceSteps([
    row({ id: "keep" }),
    row({ id: "no-name", name: null }),
    row({ id: "no-start", startedAt: null }),
    row({ id: "bad-status", status: "queued" })
  ]);

  expect(steps.map((step) => step.id)).toEqual(["keep"]);
});

test("own and adopted rows merge into one start-time order", () => {
  const own = [
    row({ id: "own-late", startedAt: SECOND }),
    row({ id: "own-same-a", startedAt: FIRST })
  ];
  const adopted = [
    row({ id: "adopted-late", startedAt: SECOND, messageId: null }),
    row({ id: "own-same-b", startedAt: FIRST, messageId: null })
  ];

  const merged = mergeTraceRows(own, adopted);

  // Same start time falls back to the id, so a replay cannot reorder the trace.
  expect(merged.map((entry) => String(entry.id))).toEqual([
    "own-same-a",
    "own-same-b",
    "adopted-late",
    "own-late"
  ]);
});

test("a merge with no adoption keeps the turn's own rows", () => {
  const own = [row({ id: "own" })];
  expect(mergeTraceRows(own, [])).toBe(own);
  expect(mergeTraceRows([], [row({ id: "adopted" })]).map((entry) => String(entry.id))).toEqual([
    "adopted"
  ]);
});

test("merging does not reorder the caller's arrays", () => {
  const own = [row({ id: "own-late", startedAt: SECOND }), row({ id: "own-early" })];
  const adopted = [row({ id: "adopted", startedAt: FIRST, messageId: null })];

  mergeTraceRows(own, adopted);

  expect(own.map((entry) => String(entry.id))).toEqual(["own-late", "own-early"]);
  expect(adopted.map((entry) => String(entry.id))).toEqual(["adopted"]);
});

function turn(
  id: string,
  role: TraceTurnMessage["role"],
  createdAt: string
): TraceTurnMessage {
  return { id, role, createdAt };
}

test("an ownerless card lands in the turn that ran it, not the newest reply", () => {
  const messages = [
    turn("prompt-1", "user", "2026-12-07T09:14:00.000Z"),
    turn("reply-1", "assistant", "2026-12-07T09:14:04.000Z"),
    turn("prompt-2", "user", "2026-12-07T09:15:00.000Z"),
    turn("reply-2", "assistant", "2026-12-07T09:15:04.000Z")
  ];

  const assigned = assignOrphanRows(
    [
      row({ id: "first-turn", messageId: null, startedAt: "2026-12-07T09:14:02.000Z" }),
      row({ id: "second-turn-a", messageId: null, startedAt: "2026-12-07T09:15:01.000Z" }),
      row({ id: "second-turn-b", messageId: null, startedAt: "2026-12-07T09:15:02.000Z" })
    ],
    messages
  );

  expect([...assigned.keys()]).toEqual(["reply-1", "reply-2"]);
  expect(assigned.get("reply-1")?.map((entry) => String(entry.id))).toEqual(["first-turn"]);
  expect(assigned.get("reply-2")?.map((entry) => String(entry.id))).toEqual([
    "second-turn-a",
    "second-turn-b"
  ]);
});

test("a card with no reply after it stays unassigned rather than moving back a turn", () => {
  const messages = [
    turn("prompt-1", "user", "2026-12-07T09:14:00.000Z"),
    turn("reply-1", "assistant", "2026-12-07T09:14:04.000Z"),
    turn("prompt-2", "user", "2026-12-07T09:15:00.000Z")
  ];

  const assigned = assignOrphanRows(
    [row({ id: "waiting", messageId: null, startedAt: "2026-12-07T09:15:01.000Z" })],
    messages
  );

  expect(assigned.size).toBe(0);
});

test("a card above the first prompt, or with an unreadable start, claims no reply", () => {
  const messages = [
    turn("prompt-1", "user", "2026-12-07T09:14:00.000Z"),
    turn("reply-1", "assistant", "2026-12-07T09:14:04.000Z")
  ];

  const assigned = assignOrphanRows(
    [
      row({ id: "before-prompt", messageId: null, startedAt: "2026-12-07T09:13:00.000Z" }),
      row({ id: "bad-start", messageId: null, startedAt: "not a date" })
    ],
    messages
  );

  expect(assigned.size).toBe(0);
});

test("a later card in one turn attaches to the next reply, not the one above it", () => {
  const messages = [
    turn("prompt-1", "user", "2026-12-07T09:14:00.000Z"),
    turn("reply-1", "assistant", "2026-12-07T09:14:04.000Z"),
    turn("reply-2", "assistant", "2026-12-07T09:14:08.000Z")
  ];

  const assigned = assignOrphanRows(
    [row({ id: "second-half", messageId: null, startedAt: "2026-12-07T09:14:06.000Z" })],
    messages
  );

  expect([...assigned.keys()]).toEqual(["reply-2"]);
});
