import { expect, test } from "bun:test";
import type { Message } from "../session";
import { formatMessageDay, groupMessagesByDay } from "./dayDivider";

const NOW = new Date(2026, 10, 30, 12, 0, 0);

function iso(year: number, monthIndex: number, day: number, hours = 12, minutes = 0): string {
  return new Date(year, monthIndex, day, hours, minutes).toISOString();
}

function message(id: string, createdAt: string, role: Message["role"] = "user"): Message {
  return {
    id,
    conversationId: "conversation-1",
    role,
    text: id,
    createdAt,
    deviceId: "device-1",
    status: "complete"
  };
}

test("Today and Yesterday follow the local calendar, not elapsed hours", () => {
  expect(formatMessageDay(iso(2026, 10, 30, 0, 0), NOW)).toEqual({
    key: "2026-11-30",
    label: "Today"
  });
  expect(formatMessageDay(iso(2026, 10, 30, 23, 59), NOW)).toEqual({
    key: "2026-11-30",
    label: "Today"
  });
  expect(formatMessageDay(iso(2026, 10, 29, 23, 59), NOW)).toEqual({
    key: "2026-11-29",
    label: "Yesterday"
  });
  expect(formatMessageDay(iso(2026, 10, 27, 8, 30), NOW)).toEqual({
    key: "2026-11-27",
    label: "27 Nov"
  });
});

test("invalid ISO strings return null instead of a divider", () => {
  expect(formatMessageDay("", NOW)).toBeNull();
  expect(formatMessageDay("not-a-date", NOW)).toBeNull();
  expect(formatMessageDay("2026-13-45T99:99:99Z", NOW)).toBeNull();
});

test("groups preserve order and merge adjacent messages from the same day", () => {
  const days = groupMessagesByDay(
    [
      message("older", iso(2026, 10, 27, 10, 0)),
      message("yesterday", iso(2026, 10, 29, 9, 0)),
      message("today-a", iso(2026, 10, 30, 9, 0)),
      message("today-b", iso(2026, 10, 30, 11, 0))
    ],
    NOW
  );

  expect(days.map((day) => day.key)).toEqual(["2026-11-27", "2026-11-29", "2026-11-30"]);
  expect(days.map((day) => day.label)).toEqual(["27 Nov", "Yesterday", "Today"]);
  expect(days[2]?.messages.map((entry) => entry.id)).toEqual(["today-a", "today-b"]);
  expect(days.flatMap((day) => day.messages.map((entry) => entry.id))).toEqual([
    "older",
    "yesterday",
    "today-a",
    "today-b"
  ]);
});

test("a forked reply stays on the prompt's day instead of opening a new one", () => {
  const prompt = message("prompt", iso(2026, 10, 27, 9, 0));
  const fork: Message = {
    ...message("fork", iso(2026, 10, 30, 10, 0), "assistant"),
    parentId: prompt.id,
    branchAt: iso(2026, 10, 30, 10, 0)
  };

  const days = groupMessagesByDay([prompt, fork], NOW);

  // The fork was written today, but it is a second version of the answer to
  // the 27 Nov prompt, not a new exchange. A folio between them would say the
  // prompt waited three days for its own reply.
  expect(days).toHaveLength(1);
  expect(days[0]?.key).toBe("2026-11-27");
  expect(days[0]?.label).toBe("27 Nov");
  expect(days[0]?.messages.map((entry) => entry.id)).toEqual(["prompt", "fork"]);
});

test("a fork with an unreadable timestamp still follows its prompt's day", () => {
  const prompt = message("prompt", iso(2026, 10, 27, 9, 0));
  const fork: Message = {
    ...message("fork", "not-a-date", "assistant"),
    parentId: prompt.id,
    branchAt: "not-a-date"
  };

  const days = groupMessagesByDay([prompt, fork], NOW);

  expect(days).toHaveLength(1);
  expect(days[0]?.key).toBe("2026-11-27");
});

test("a fork whose prompt has no readable date keeps its own day", () => {
  const prompt = message("prompt", "not-a-date");
  const fork: Message = {
    ...message("fork", iso(2026, 10, 30, 10, 0), "assistant"),
    parentId: prompt.id,
    branchAt: iso(2026, 10, 30, 10, 0)
  };

  const days = groupMessagesByDay([prompt, fork], NOW);

  expect(days).toHaveLength(2);
  expect(days[0]?.key).toBe("unknown");
  expect(days[1]?.key).toBe("2026-11-30");
});

test("a fork with no user prompt above it keeps its own day", () => {
  const orphan = message("orphan", iso(2026, 10, 27, 9, 0), "assistant");
  const fork: Message = {
    ...message("fork", iso(2026, 10, 30, 10, 0), "assistant"),
    branchAt: iso(2026, 10, 30, 10, 0)
  };

  const days = groupMessagesByDay([orphan, fork], NOW);

  expect(days).toHaveLength(2);
  expect(days[1]?.key).toBe("2026-11-30");
});

test("a normal reply that crosses midnight still opens its own day", () => {
  const prompt = message("prompt", iso(2026, 10, 29, 23, 50));
  const reply = message("reply", iso(2026, 10, 30, 0, 10), "assistant");

  const days = groupMessagesByDay([prompt, reply], NOW);

  // Only a fork inherits the prompt's day. A reply sent after midnight is a
  // real time boundary, and the folio is the honest reading of it.
  expect(days).toHaveLength(2);
  expect(days[1]?.key).toBe("2026-11-30");
  expect(days[1]?.messages.map((entry) => entry.id)).toEqual(["reply"]);
});

test("an empty transcript has no groups", () => {
  expect(groupMessagesByDay([], NOW)).toEqual([]);
});

test("a message with an invalid timestamp is kept with no divider label", () => {
  const invalid = message("invalid", "not-a-date");
  const valid = message("valid", iso(2026, 10, 30, 9, 0));
  const days = groupMessagesByDay([invalid, valid], NOW);

  expect(days).toHaveLength(2);
  expect(days[0]).toEqual({ key: "unknown", label: "", messages: [invalid] });
  expect(days[1]?.key).toBe("2026-11-30");
  expect(days[1]?.messages.map((entry) => entry.id)).toEqual(["valid"]);
});

test("an invalid timestamp after a valid one stays inside that day, in order", () => {
  const first = message("first", iso(2026, 10, 30, 9, 0));
  const invalid = message("invalid", "2026-99-99");
  const days = groupMessagesByDay([first, invalid], NOW);

  expect(days).toHaveLength(1);
  expect(days[0]?.label).toBe("Today");
  expect(days[0]?.messages.map((entry) => entry.id)).toEqual(["first", "invalid"]);
});
