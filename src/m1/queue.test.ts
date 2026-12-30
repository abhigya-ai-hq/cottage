import { expect, test } from "bun:test";
import {
  M1_QUEUE_SAVE_FAILURE,
  M1_QUEUE_SWITCH_NOTICE,
  appendQueued,
  queueAnnouncement,
  queueCaption,
  removeQueued,
  type M1QueuedMessage
} from "./queue";

const first: M1QueuedMessage = { id: "queued-1", text: "First follow-up" };
const second: M1QueuedMessage = { id: "queued-2", text: "Second follow-up" };

test("the announcement names the count and says nothing when the queue is empty", () => {
  expect(queueAnnouncement(0)).toBe("");
  expect(queueAnnouncement(1)).toBe("1 message queued");
  expect(queueAnnouncement(2)).toBe("2 messages queued");
  // A negative count cannot be produced, but the label must not read "−1".
  expect(queueAnnouncement(-1)).toBe("");
});

test("the caption says what the queue is doing without repeating the announcement", () => {
  expect(queueCaption(1, "sending")).toBe("1 message queued · sends in order after each reply");
  expect(queueCaption(2, "sending")).toBe("2 messages queued · sends in order after each reply");
  expect(queueCaption(1, "paused")).toBe("1 message queued · paused");
});

test("queue operations are immutable and keep the order they were typed in", () => {
  const empty: readonly M1QueuedMessage[] = [];
  const one = appendQueued(empty, first);
  const two = appendQueued(one, second);

  expect(empty).toEqual([]);
  expect(one).toEqual([first]);
  expect(two).toEqual([first, second]);

  // Removing returns a new list and never mutates the one it was given.
  expect(removeQueued(two, "queued-1")).toEqual([second]);
  expect(removeQueued(two, "missing")).toEqual([first, second]);
  expect(two).toEqual([first, second]);
});

test("the failure and switch copy state what happened and where the text is", () => {
  // A failed queued send must not read as a lost message.
  expect(M1_QUEUE_SAVE_FAILURE).toContain("wasn't sent");
  expect(M1_QUEUE_SAVE_FAILURE).toContain("still queued");
  // A refused conversation change must name the queue, not a generic block.
  expect(M1_QUEUE_SWITCH_NOTICE).toContain("Queued messages");
  expect(M1_QUEUE_SWITCH_NOTICE).toContain("before changing conversations");
});
