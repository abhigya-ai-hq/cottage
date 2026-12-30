import { expect, test } from "bun:test";
import { createIdFromString } from "@evolu/common";
import {
  AGENT_MESSAGE_CHANNEL,
  AGENT_TOOL_CHANNEL,
  TOOL_OUTPUT_MAX_LENGTH,
  TOOL_OUTPUT_TRUNCATION_MARKER,
  agentMessageRowId,
  agentToolCallRowId,
  createEvoluAgentWriter,
  normaliseTimestamp,
  truncateToolOutput,
  type AgentMessageEvent,
  type AgentToolEvent
} from "./evoluAgent";
import type { M1Evolu } from "./evoluSchema";
import { parseMessageThinking } from "./messageThinking";

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

// Evolu ids are 22 base64url characters, so fixed test constants have to be
// derived rather than written as words.
const CONVERSATION_ID = createIdFromString("test-conversation-1");
const OTHER_CONVERSATION_ID = createIdFromString("test-conversation-2");
const MESSAGE_ID = "message-1";
const TOOL_CALL_ID = "tool-call-1";
const STARTED_AT = "2026-12-01T10:00:00.000Z";
const SENT_AT = "2026-12-01T10:00:01.000Z";

function createFakeEvolu(): {
  evolu: M1Evolu;
  tables: Tables;
  writes: string[];
  failNext: () => void;
} {
  const tables: Tables = { conversation: [], message: [], project: [], toolCall: [] };
  const writes: string[] = [];
  let nextFails = false;

  function upsert(
    table: string,
    values: Row,
    options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
  ): { id: unknown } {
    writes.push(table);
    if (nextFails) {
      nextFails = false;
      options?.onError?.(new Error("refused"));
      return { id: values.id };
    }
    const rows = (tables[table] ??= []);
    const index = rows.findIndex((row) => row.id === values.id);
    const stored = {
      ...values,
      createdAt: values.createdAt ?? "2026-12-01T10:00:00.000Z",
      updatedAt: null,
      isDeleted: 0,
      ownerId: "owner"
    };
    if (index === -1) rows.push(stored);
    else rows[index] = { ...rows[index], ...stored };
    options?.onSuccess?.();
    return { id: values.id };
  }

  const evolu = {
    upsert,
    update(
      table: string,
      values: Row,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      const rows = (tables[table] ??= []);
      const row = rows.find((item) => item.id === values.id);
      if (!row) {
        options?.onError?.(new Error("missing"));
        return { id: values.id };
      }
      Object.assign(row, values);
      options?.onSuccess?.();
      return { id: values.id };
    },
    async loadQuery() {
      return [];
    },
    getQueryRows() {
      return [];
    },
    subscribeQuery() {
      return () => () => {};
    }
  } as unknown as M1Evolu;

  return {
    evolu,
    tables,
    writes,
    failNext: () => {
      nextFails = true;
    }
  };
}

function messageEvent(overrides: Partial<AgentMessageEvent> = {}): AgentMessageEvent {
  return {
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    role: "user",
    text: "hello",
    createdAt: SENT_AT,
    ...overrides
  };
}

function toolEvent(overrides: Partial<AgentToolEvent> = {}): AgentToolEvent {
  return {
    conversationId: CONVERSATION_ID,
    toolCallId: TOOL_CALL_ID,
    messageId: MESSAGE_ID,
    name: "read",
    status: "running",
    input: { path: "notes/today.md" },
    output: null,
    startedAt: STARTED_AT,
    ...overrides
  };
}

test("the event channels are the two the runtime emits", () => {
  expect(AGENT_MESSAGE_CHANNEL).toBe("agent://message");
  expect(AGENT_TOOL_CHANNEL).toBe("agent://tool");
});

test("a user message is written once, trimmed, on this device", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  expect(await writer.writeMessage(messageEvent({ text: "  hello  " }))).toBe(true);

  expect(tables.message).toHaveLength(1);
  expect(tables.message[0]).toMatchObject({
    id: agentMessageRowId(CONVERSATION_ID, MESSAGE_ID),
    conversationId: CONVERSATION_ID,
    role: "user",
    text: "hello",
    deviceId: "device-a",
    sentAt: SENT_AT,
    isDeleted: 0
  });
});

test("an assistant message is written with the assistant role", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  expect(
    await writer.writeMessage(messageEvent({ role: "assistant", text: "The file says so." }))
  ).toBe(true);

  expect(tables.message).toHaveLength(1);
  expect(tables.message[0]).toMatchObject({
    role: "assistant",
    text: "The file says so."
  });
});

test("an assistant message stores the thinking that produced it", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });
  const thinking = [
    {
      text: "Read the file first.",
      startedAt: "2026-12-01T10:00:00.000Z",
      endedAt: "2026-12-01T10:00:02.000Z"
    }
  ];

  expect(
    await writer.writeMessage(
      messageEvent({ role: "assistant", text: "The file says so.", thinking })
    )
  ).toBe(true);

  expect(parseMessageThinking(tables.message[0]?.thinking as string | null)).toEqual(thinking);
  // The row still carries the answer, never the reasoning.
  expect(tables.message[0]?.text).toBe("The file says so.");
});

test("a whitespace-only assistant message is skipped, not stored blank", async () => {
  const { evolu, tables, writes } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  expect(await writer.writeMessage(messageEvent({ role: "assistant", text: " \n\t " }))).toBe(
    false
  );
  expect(await writer.writeMessage(messageEvent({ role: "assistant", text: "" }))).toBe(false);

  // A tool-only or aborted turn reaches this path. Nothing is written at all,
  // so no blank bubble can sync to another device.
  expect(tables.message).toEqual([]);
  expect(writes).toEqual([]);
});

test("a synthetic replay message is not mirrored", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  expect(
    await writer.writeMessage(
      messageEvent({ role: "assistant", text: "replayed transcript", internal: true })
    )
  ).toBe(false);
  expect(tables.message).toEqual([]);
});

test("tool start followed by completed updates one row", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await writer.writeTool(toolEvent());
  expect(tables.toolCall).toHaveLength(1);
  expect(tables.toolCall[0]).toMatchObject({
    id: agentToolCallRowId(CONVERSATION_ID, TOOL_CALL_ID),
    conversationId: CONVERSATION_ID,
    name: "read",
    status: "running",
    startedAt: STARTED_AT
  });

  await writer.writeTool(toolEvent({ status: "completed", output: "today: ship it" }));

  expect(tables.toolCall).toHaveLength(1);
  const [card] = tables.toolCall;
  expect(card).toMatchObject({
    name: "read",
    status: "completed",
    startedAt: STARTED_AT,
    output: JSON.stringify("today: ship it"),
    input: JSON.stringify({ path: "notes/today.md" })
  });
});

test("a denied tool keeps its card and its reason never becomes a message", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await writer.writeTool(toolEvent({ name: "write", status: "denied" }));

  expect(tables.message).toEqual([]);
  expect(tables.toolCall).toHaveLength(1);
  expect(tables.toolCall[0]).toMatchObject({ name: "write", status: "denied" });
});

test("a failed tool is stored with its failure status", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await writer.writeTool(toolEvent({ status: "failed", output: "no such file" }));

  expect(tables.toolCall).toHaveLength(1);
  expect(tables.toolCall[0]).toMatchObject({
    status: "failed",
    output: JSON.stringify("no such file")
  });
});

test("tool output is truncated to the cap and the tail is not stored", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });
  const output = `${"a".repeat(TOOL_OUTPUT_MAX_LENGTH)}TAIL-THAT-MUST-NOT-SURVIVE`;

  await writer.writeTool(toolEvent({ status: "completed", output }));

  // The column holds JSON text, so the cap applies to the value, not to the
  // escaped string the column stores.
  const stored = tables.toolCall[0]?.output;
  expect(typeof stored).toBe("string");
  const value = JSON.parse(String(stored)) as string;
  expect(value.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_LENGTH);
  expect(value.endsWith(TOOL_OUTPUT_TRUNCATION_MARKER)).toBe(true);
  expect(value).not.toContain("TAIL-THAT-MUST-NOT-SURVIVE");
});

test("a short tool output is stored verbatim", () => {
  expect(truncateToolOutput("short")).toBe("short");
});

test("replaying the same message or tool event writes one row each", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  expect(await writer.writeMessage(messageEvent())).toBe(true);
  expect(await writer.writeMessage(messageEvent())).toBe(true);
  await writer.writeTool(toolEvent());
  await writer.writeTool(toolEvent());

  expect(tables.message).toHaveLength(1);
  expect(tables.message[0]).toMatchObject({ text: "hello", sentAt: SENT_AT });
  expect(tables.toolCall).toHaveLength(1);
});

test("the same tool-call id in another conversation is another card", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await writer.writeTool(toolEvent());
  await writer.writeTool(toolEvent({ conversationId: OTHER_CONVERSATION_ID }));

  expect(tables.toolCall).toHaveLength(2);
  expect(new Set(tables.toolCall.map((card) => card.id)).size).toBe(2);
});

test("a card names the stored row of the turn that carried it", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await writer.writeMessage(messageEvent({ role: "assistant", text: "Reading the notes." }));
  await writer.writeTool(toolEvent());

  expect(tables.toolCall[0]?.messageId).toBe(tables.message[0]?.id);
});

test("a card without a message id is stored with a null one", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await writer.writeTool(toolEvent({ messageId: null }));
  // An emitter that omits the field sends undefined, which JSON allows and the
  // type does not. It must read as "no turn", not as a hash of
  // "...:undefined" that no row can satisfy.
  await writer.writeTool(
    toolEvent({
      toolCallId: "tool-call-2",
      messageId: undefined as unknown as null
    })
  );

  expect(tables.toolCall[0]?.messageId).toBeNull();
  expect(tables.toolCall[1]?.messageId).toBeNull();
});

test("a non-string message id is refused before any write", async () => {
  const { evolu, writes } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await expect(writer.writeTool(toolEvent({ messageId: 42 as unknown as string }))).rejects.toThrow(
    "The tool card is not valid."
  );
  expect(writes).toEqual([]);
});

test("a refused write rejects instead of reporting success", async () => {
  const { evolu, failNext } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  failNext();
  await expect(writer.writeMessage(messageEvent())).rejects.toThrow(
    "The agent history change could not be stored."
  );
  failNext();
  await expect(writer.writeTool(toolEvent())).rejects.toThrow(
    "The agent history change could not be stored."
  );
});

test("an event the schema refuses never reaches Evolu", async () => {
  const { evolu, writes } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  // A blank tool name, a status the union does not list, and a bad timestamp
  // are refused at the write boundary like every other row.
  await expect(writer.writeTool(toolEvent({ name: "  " }))).rejects.toThrow(
    "The tool card is not valid."
  );
  await expect(
    writer.writeTool(toolEvent({ status: "paused" as AgentToolEvent["status"] }))
  ).rejects.toThrow("The tool card is not valid.");
  await expect(writer.writeTool(toolEvent({ startedAt: "yesterday" }))).rejects.toThrow(
    "The agent history timestamp is not valid."
  );
  expect(writes).toEqual([]);
});

test("a completion keeps the input the start stored", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });
  const input = { path: "notes/today.md", limit: 40 };

  await writer.writeTool(toolEvent({ input }));
  await writer.writeTool(toolEvent({ status: "completed", input, output: "today: ship it" }));

  // The card is one row, and the arguments survive the update because the
  // event type has no optional field that could leave them behind.
  expect(tables.toolCall).toHaveLength(1);
  expect(JSON.parse(String(tables.toolCall[0]?.input))).toEqual(input);
});

test("a whole-file input is capped into a valid JSON preview", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });
  const input = { path: "notes/today.md", content: "x".repeat(TOOL_OUTPUT_MAX_LENGTH * 2) };

  await writer.writeTool(toolEvent({ name: "write", input }));

  const stored = String(tables.toolCall[0]?.input);
  // It still parses: a cut JSON string would break every reader downstream.
  const value = JSON.parse(stored) as { truncated: boolean; preview: string };
  expect(value.truncated).toBe(true);
  expect(typeof value.preview).toBe("string");
  expect(Array.from(value.preview).length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_LENGTH);
  expect(value.preview.endsWith(TOOL_OUTPUT_TRUNCATION_MARKER)).toBe(true);
  expect(Array.from(stored).length).toBeLessThan(TOOL_OUTPUT_MAX_LENGTH * 2);
});

test("an input under the cap is stored as given", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });
  const input = { path: "notes/today.md" };

  await writer.writeTool(toolEvent({ input }));

  expect(tables.toolCall[0]?.input).toBe(JSON.stringify(input));
});

test("a timestamp is normalised to the stored DateIso shape", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  expect(normaliseTimestamp("2026-12-01T12:00:01.000+02:00")).toBe(SENT_AT);
  expect(normaliseTimestamp("2026-12-01T10:00:01.123456789Z")).toBe("2026-12-01T10:00:01.123Z");

  // The same moment written from another offset, and a nanosecond fraction,
  // both land on the one string every device compares.
  await writer.writeMessage(messageEvent({ createdAt: "2026-12-01T12:00:01.000+02:00" }));
  await writer.writeTool(toolEvent({ startedAt: "2026-12-01T10:00:00.987654321Z" }));

  expect(tables.message[0]?.sentAt).toBe(SENT_AT);
  expect(tables.toolCall[0]?.startedAt).toBe("2026-12-01T10:00:00.987Z");
});

test("an invalid message timestamp rejects and writes nothing", async () => {
  const { evolu, tables, writes } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  await expect(writer.writeMessage(messageEvent({ createdAt: "yesterday" }))).rejects.toThrow(
    "The agent history timestamp is not valid."
  );
  expect(tables.message).toEqual([]);
  expect(writes).toEqual([]);
});

test("a payload that is not a string is refused, not crashed on", async () => {
  const { evolu, writes } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  // Straight off a channel, so `text` can be any JSON value at runtime.
  const event = messageEvent({ text: 42 as unknown as string });
  await expect(writer.writeMessage(event)).rejects.toThrow("The agent message is not valid.");
  expect(writes).toEqual([]);
});

test("a role the transcript does not store is skipped", async () => {
  const { evolu, tables } = createFakeEvolu();
  const writer = createEvoluAgentWriter(evolu, { deviceId: "device-a" });

  expect(await writer.writeMessage(messageEvent({ role: "system" }))).toBe(false);
  expect(tables.message).toEqual([]);
});

test("a capped output never splits a surrogate pair", () => {
  const output = "\u{1F600}".repeat(TOOL_OUTPUT_MAX_LENGTH + 1);
  const capped = truncateToolOutput(output);

  expect(Array.from(capped).length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_LENGTH);
  // Nothing but whole emoji and the marker remains: a split surrogate pair
  // would leave a lone half behind.
  expect(capped.replace(/\u{1F600}/gu, "").replace(TOOL_OUTPUT_TRUNCATION_MARKER, "")).toBe("");
  expect(capped.endsWith(TOOL_OUTPUT_TRUNCATION_MARKER)).toBe(true);
});
