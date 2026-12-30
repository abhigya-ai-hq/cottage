import { expect, test } from "bun:test";
import {
  M1_THINKING_MAX_CHARS,
  parseMessageThinking,
  parseThinkingParts,
  serialiseMessageThinking,
  thinkingSeconds
} from "./messageThinking";

const STARTED_AT = "2026-12-01T10:00:00.000Z";
const ENDED_AT = "2026-12-01T10:00:04.000Z";

test("a message row round-trips its parts in order", () => {
  const parts = [
    { text: "Look at the file.", startedAt: STARTED_AT, endedAt: ENDED_AT },
    { text: "Then answer.", startedAt: "2026-12-01T10:00:05.000Z", endedAt: ENDED_AT }
  ];

  expect(parseMessageThinking(serialiseMessageThinking(parts))).toEqual(parts);
});

test("a row written before the column reads no thinking", () => {
  expect(parseMessageThinking(null)).toEqual([]);
  expect(parseMessageThinking(undefined)).toEqual([]);
  expect(parseMessageThinking("")).toEqual([]);
});

test("corrupt JSON reads no thinking instead of hiding the reply", () => {
  expect(parseMessageThinking("{not json")).toEqual([]);
  expect(parseMessageThinking('{"text":"one"}')).toEqual([]);
});

test("parts without readable timestamps are refused as a payload", () => {
  expect(parseThinkingParts([{ text: "Half.", startedAt: STARTED_AT, endedAt: null }])).toBeNull();
  expect(
    parseThinkingParts([{ text: "Half.", startedAt: "yesterday", endedAt: ENDED_AT }])
  ).toBeNull();
});

test("serialising drops blank parts and caps long text", () => {
  const parts = [
    { text: "  ", startedAt: STARTED_AT, endedAt: ENDED_AT },
    { text: "a".repeat(M1_THINKING_MAX_CHARS + 10), startedAt: STARTED_AT, endedAt: ENDED_AT }
  ];

  const read = parseMessageThinking(serialiseMessageThinking(parts));

  expect(read).toHaveLength(1);
  expect(read[0]?.text).toHaveLength(M1_THINKING_MAX_CHARS);
});

test("a part reports whole seconds, at least one", () => {
  expect(thinkingSeconds({ text: "", startedAt: STARTED_AT, endedAt: ENDED_AT })).toBe(4);
  expect(thinkingSeconds({ text: "", startedAt: STARTED_AT, endedAt: STARTED_AT })).toBe(1);
  expect(thinkingSeconds({ text: "", startedAt: STARTED_AT, endedAt: null })).toBe(1);
});
