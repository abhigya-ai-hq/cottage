import { expect, test } from "bun:test";
import {
  clearQueuedConversationOpener,
  hasQueuedConversationOpener,
  registerConversationOpener,
  requestConversationOpener
} from "./conversationEntry";

test("conversation opener queues cold-start targets until the chat mounts", () => {
  clearQueuedConversationOpener();
  const opened: string[] = [];
  expect(requestConversationOpener("conv-cold")).toBe(false);
  expect(hasQueuedConversationOpener()).toBe(true);

  const stop = registerConversationOpener((id) => opened.push(id));
  expect(opened).toEqual(["conv-cold"]);
  expect(hasQueuedConversationOpener()).toBe(false);

  expect(requestConversationOpener("conv-warm")).toBe(true);
  expect(opened).toEqual(["conv-cold", "conv-warm"]);

  stop();
  expect(requestConversationOpener("conv-after")).toBe(false);
  expect(hasQueuedConversationOpener()).toBe(true);
  clearQueuedConversationOpener();
  expect(hasQueuedConversationOpener()).toBe(false);
});
