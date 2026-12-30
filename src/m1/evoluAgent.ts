/**
 * Agent history over Evolu.
 *
 * The native runtime emits `agent://message` and `agent://tool`; this module is
 * the only place those events become rows. It is a writer, not a listener: the
 * shell decides when to hand an event over, so nothing here opens a channel,
 * talks to a server, or reads configuration.
 *
 * Two rules shape the mapping:
 *
 * - A message row is written only when its text is non-empty after trimming.
 *   `message.text` is `NonEmptyTrimmedString`, so a tool-only turn and an
 *   aborted turn must not store a row that renders as a blank bubble.
 * - A tool card is one row per Pi tool-call id. The row id is derived from the
 *   conversation id and that call id rather than created at random, so a
 *   replay of the same event, a completion that follows a start, and another
 *   device that saw the same call all land on the same row.
 *
 * A tool card writes every one of its fields on every event, so an update can
 * never silently clear a value the start stored: the event type has no optional
 * card fields, only explicit nulls.
 *
 * The full tool output and a large tool input are intentionally not stored.
 * Only a capped prefix survives in Evolu; everything else stays in the live
 * session, which is exactly as durable as the session itself.
 */

import { DateIso, Json, NonEmptyTrimmedString100, createIdFromString } from "@evolu/common";
import {
  ConversationId,
  MessageId,
  ToolCallId,
  ToolCallStatus,
  messageRowValues,
  type AgentToolStatus,
  type M1Evolu,
  type ToolCallRow
} from "./evoluSchema";
import type { Message } from "./session";
import type { ThinkingPart } from "./messageThinking";

/** The Tauri channel a completed agent message arrives on. */
export const AGENT_MESSAGE_CHANNEL = "agent://message";
/** The Tauri channel a tool-call start or update arrives on. */
export const AGENT_TOOL_CHANNEL = "agent://tool";

/**
 * How much of a tool card's text is stored: the result, and the serialised
 * arguments when they are larger. The cap counts Unicode code points, so a
 * surrogate pair is never split. Small enough that a card holding a whole file
 * cannot dominate the synced database.
 */
export const TOOL_OUTPUT_MAX_LENGTH = 4000;

/** Appended in place of the removed tail, so a reader can tell it was cut. */
export const TOOL_OUTPUT_TRUNCATION_MARKER = "\n… [truncated]";

/**
 * One agent message, as the runtime reports it.
 *
 * `messageId` is the Pi message id, not a row id. `createdAt` is required so a
 * replay writes the same `sentAt` instead of moving the turn to the end of the
 * transcript.
 */
export interface AgentMessageEvent {
  readonly conversationId: string;
  readonly messageId: string;
  /**
   * Deliberately `string`, not `Role`: the value comes off a Tauri channel, so
   * an unexpected role is a payload to skip rather than a type the compiler
   * already rejected.
   */
  readonly role: string;
  readonly text: string;
  /** ISO 8601. Normalised to `toISOString()` before storage. */
  readonly createdAt: string;
  /**
   * The reasoning stretches behind this reply, oldest first. Each one keeps
   * its own start and end, so thinking around a tool call is not joined.
   * Display-only: it never enters the message text or the model context.
   */
  readonly thinking?: readonly ThinkingPart[];
  /**
   * Set for a synthetic message produced by replaying history into a new
   * session. Such a message is prompt plumbing, not a turn the person took, so
   * it is never mirrored.
   */
  readonly internal?: boolean;
}

/**
 * One tool card, as the runtime reports it.
 *
 * Every event for one `toolCallId` carries the complete card, with explicit
 * nulls rather than omitted fields. An upsert writes the columns it is given,
 * so an optional field would let a completion clear the arguments the start
 * stored.
 */
export interface AgentToolEvent {
  readonly conversationId: string;
  /** Pi's tool-call id. The row is keyed by it. */
  readonly toolCallId: string;
  /**
   * The Pi id of the assistant message that carried the call.
   *
   * The runtime sends null unless that assistant message wrote a text row: a
   * tool-only turn is not mirrored as a message, so there is no row to name.
   */
  readonly messageId: string | null;
  readonly name: string;
  readonly status: AgentToolStatus;
  /** The arguments the tool ran with, or null when there are none. Capped. */
  readonly input: unknown | null;
  /** The result text, or null. Truncated before storage. */
  readonly output: string | null;
  /** ISO 8601. The call's start time; it does not move on later updates. */
  readonly startedAt: string;
}

export class AgentHistoryError extends Error {
  constructor(message = "The agent history change could not be stored.") {
    super(message);
    this.name = "AgentHistoryError";
  }
}

export interface AgentHistoryWriter {
  /**
   * Stores one message and resolves `true`, or resolves `false` when the event
   * is skipped: empty text, a synthetic replay message, or a role this client
   * does not mirror. A refused write rejects.
   */
  writeMessage(event: AgentMessageEvent): Promise<boolean>;
  /** Stores or updates one tool card. A refused write rejects. */
  writeTool(event: AgentToolEvent): Promise<void>;
}

/**
 * Per-device inputs of the writer. The device id is not on the event: the
 * runtime does not decide which device a row belongs to, the client does.
 */
export interface AgentHistoryOptions {
  /** This device's id, written to every mirrored message row. */
  readonly deviceId: string;
}

/**
 * Derives the message row id for one Pi message.
 *
 * A hash of the two ids is stable on every device and across replays, and it
 * cannot collide with a randomly created row. The `cottage.agent.message:`
 * prefix keeps the hash input distinct from the tool-call one.
 */
export function agentMessageRowId(conversationId: string, messageId: string): string {
  return createIdFromString<"Message">(`cottage.agent.message:${conversationId}:${messageId}`);
}

/**
 * Derives the tool-card row id for one Pi tool call. Keyed by the call id, so
 * a start and its completion target the same row, and replay cannot insert a
 * second card.
 */
export function agentToolCallRowId(conversationId: string, toolCallId: string): string {
  return createIdFromString<"ToolCall">(`cottage.agent.toolCall:${conversationId}:${toolCallId}`);
}

/**
 * Normalises a timestamp to the exact shape `DateIso` stores.
 *
 * A date string with an offset, a nanosecond fraction, or any other accepted
 * spelling becomes the UTC `toISOString()` form, so every device writes the
 * same `sentAt` / `startedAt` for the same moment. An unparseable value is
 * refused here, before it can reach Evolu.
 */
export function normaliseTimestamp(value: string): string {
  if (typeof value !== "string") {
    throw new AgentHistoryError("The agent history timestamp is not valid.");
  }
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) {
    throw new AgentHistoryError("The agent history timestamp is not valid.");
  }
  return new Date(millis).toISOString();
}

/** Cuts text to the cap on a code point and marks the cut. */
function capText(text: string): string {
  const codePoints = Array.from(text);
  if (codePoints.length <= TOOL_OUTPUT_MAX_LENGTH) return text;
  const room = TOOL_OUTPUT_MAX_LENGTH - Array.from(TOOL_OUTPUT_TRUNCATION_MARKER).length;
  return codePoints.slice(0, room).join("") + TOOL_OUTPUT_TRUNCATION_MARKER;
}

/** The capped, marked form of a tool result. The tail is never stored. */
export function truncateToolOutput(output: string): string {
  return capText(output);
}

/**
 * The capped JSON text of a tool's arguments.
 *
 * A `write` argument carries a whole file, and the row syncs to every device,
 * so the serialised form is capped like the output. A truncated JSON *string*
 * would not parse, so the cut is stored as a valid object: `truncated` plus a
 * capped preview of the original text.
 */
function cappedInputJson(input: unknown): string {
  const serialised = JSON.stringify(input);
  if (typeof serialised !== "string") {
    throw new AgentHistoryError("The tool card is not valid.");
  }
  if (Array.from(serialised).length <= TOOL_OUTPUT_MAX_LENGTH) return serialised;
  return JSON.stringify({ truncated: true, preview: capText(serialised) });
}

/**
 * The row id of the turn that carried a call, or null.
 *
 * An emitter that omits the field sends `undefined`, which the TypeScript type
 * forbids but JSON does not, so it is treated as null: hashing `...:undefined`
 * would store a reference no row can satisfy. Any other non-string value is a
 * broken payload and is refused.
 */
function agentToolMessageId(conversationId: string, messageId: unknown): ToolCallRow["messageId"] {
  if (messageId === null || messageId === undefined) return null;
  if (typeof messageId !== "string") {
    throw new AgentHistoryError("The tool card is not valid.");
  }
  return MessageId.orThrow(agentMessageRowId(conversationId, messageId));
}

/**
 * Values accepted by the tool-call table, derived from the event.
 *
 * The `messageId` is mapped through the same derivation a message row uses, so
 * a card and its turn resolve to each other.
 */
export function toolCallRowValues(event: AgentToolEvent) {
  const input = event.input;
  return {
    id: ToolCallId.orThrow(agentToolCallRowId(event.conversationId, event.toolCallId)),
    conversationId: ConversationId.orThrow(event.conversationId),
    messageId: agentToolMessageId(event.conversationId, event.messageId),
    name: NonEmptyTrimmedString100.orThrow(event.name.trim()),
    status: ToolCallStatus.orThrow(event.status),
    // `Json` is a string that parses to JSON, not the value itself, the same
    // way each `messageAttachment` row stores its attachment object. A null
    // input is written as null, never as a serialised `null`, so "no
    // arguments" reads back clearly.
    input: input === null ? null : Json.orThrow(cappedInputJson(input)),
    output:
      event.output === null ? null : Json.orThrow(JSON.stringify(truncateToolOutput(event.output))),
    startedAt: DateIso.orThrow(normaliseTimestamp(event.startedAt))
  };
}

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
          reject(new AgentHistoryError());
        }
      });
    } catch {
      settled = true;
      reject(new AgentHistoryError());
    }
  });
}

export function createEvoluAgentWriter(
  evolu: M1Evolu,
  options: AgentHistoryOptions
): AgentHistoryWriter {
  const deviceId = options.deviceId;

  async function writeMessage(event: AgentMessageEvent): Promise<boolean> {
    if (event.internal === true) return false;
    // The role arrives off a channel, so it is validated rather than trusted:
    // anything but the two stored roles is skipped, not written under a third.
    const role = event.role;
    if (role !== "user" && role !== "assistant") return false;
    // Same reason: a payload that is not a string would throw a `TypeError`
    // from `trim`, so it is refused as a payload error instead.
    if (typeof event.text !== "string") {
      throw new AgentHistoryError("The agent message is not valid.");
    }
    const text = event.text.trim();
    // The schema refuses an empty message, and a tool-only or aborted turn
    // produces exactly that text. Skipping here is the rule, not a caught
    // error: the caller is not told a blank turn was stored.
    if (text === "") return false;

    let values;
    try {
      const message: Message = {
        id: agentMessageRowId(event.conversationId, event.messageId),
        conversationId: event.conversationId,
        role,
        text,
        createdAt: normaliseTimestamp(event.createdAt),
        deviceId,
        status: "complete",
        ...(event.thinking === undefined || event.thinking.length === 0
          ? {}
          : { thinking: event.thinking })
      };
      values = messageRowValues(message);
    } catch (error) {
      if (error instanceof AgentHistoryError) throw error;
      throw new AgentHistoryError("The agent message is not valid.");
    }

    await mutation((mutationOptions) => evolu.upsert("message", values, mutationOptions));
    return true;
  }

  async function writeTool(event: AgentToolEvent): Promise<void> {
    let values;
    try {
      values = toolCallRowValues(event);
    } catch (error) {
      if (error instanceof AgentHistoryError) throw error;
      throw new AgentHistoryError("The tool card is not valid.");
    }
    await mutation((mutationOptions) => evolu.upsert("toolCall", values, mutationOptions));
  }

  return { writeMessage, writeTool };
}
