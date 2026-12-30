/**
 * Local conversation state for the M1 chat.
 *
 * Messages are held in memory and never stored here: a reload starts a new,
 * empty conversation. Display order is the deterministic total order
 * `(createdAt, deviceId, id)`, so two devices that append in the same
 * millisecond still produce the same transcript. The one preference this
 * module reads is the system instruction, resolved from local storage when a
 * context is built.
 */

import { createId, createRandomBytes } from "@evolu/common";
import type { MessageAttachment } from "./attachments";
import type { ConversationRecord } from "./conversationStore";
import { systemInstruction } from "./instructions";
import { composeSystemMessage } from "./memory/prompt";
import type { ThinkingPart } from "./messageThinking";

export type Role = "user" | "assistant";

export interface Message {
  readonly id: string;
  readonly conversationId: string;
  readonly role: Role;
  readonly text: string;
  readonly createdAt: string;
  readonly deviceId: string;
  readonly status: "complete";
  /**
   * Images attached to the message, oldest first. Written into the synced
   * attachment column so every linked device can render and send them.
   */
  readonly attachments?: readonly MessageAttachment[];
  /**
   * Reasoning the model did for this reply, oldest first. Each part is a
   * separate stretch, so thinking before and after a tool call stays apart.
   * Optional and absent on every row written before thinking was kept; never
   * included in the model context or in the copied text.
   */
  readonly thinking?: readonly ThinkingPart[];
  /**
   * The message this one continues: the turn it answers, or the turn whose
   * place a fork takes. Optional and absent on every row written before
   * branches existed, which is what `chat/branches.ts` reads as "linear".
   */
  readonly parentId?: string | null;
  /**
   * When this turn started a branch, or absent when it is the only
   * continuation of its parent. A fork sets it; nothing else does. It orders
   * the siblings at one branch point, so the newest fork is the default.
   */
  readonly branchAt?: string | null;
}

export interface Conversation {
  readonly id: string;
  readonly title: string;
  readonly model: string;
  readonly createdAt: string;
  /**
   * The chat this one was copied from, or absent/null when it is not a branch.
   * Provenance points one hop: the immediate parent's id, never its title,
   * because a stored title would go stale after a rename.
   */
  readonly forkedFromConversationId?: string | null;
  /**
   * The turn the copy ends at, in the origin conversation. It names a message
   * the branch does not contain, so it is informational provenance rather than
   * a parent edge.
   */
  readonly forkedFromMessageId?: string | null;
}

/** One text part of a multimodal user message. */
export interface ContextTextPart {
  readonly type: "text";
  readonly text: string;
}

/** One image part, carried inline as a data URL. */
export interface ContextImagePart {
  readonly type: "image_url";
  readonly image_url: { readonly url: string };
}

export type ContextContentPart = ContextTextPart | ContextImagePart;

/** One message in the shape the chat-completions endpoint expects. */
export interface ContextMessage {
  readonly role: Role | "system";
  readonly content: string | readonly ContextContentPart[];
}

/** A per-tab identifier, generated once per page load by the caller. */
export function newDeviceId(): string {
  return crypto.randomUUID();
}

export function newConversation(model: string, title: string): Conversation {
  return {
    id: createId({ randomBytes: createRandomBytes() }),
    title,
    model,
    createdAt: new Date().toISOString()
  };
}

export interface AppendInput {
  readonly role: Role;
  readonly text: string;
  readonly deviceId: string;
  /**
   * The message this turn continues. Absent means "no parent", which the
   * transcript reads as a linear predecessor when the build that wrote it
   * predates branches.
   */
  readonly parentId?: string | null;
  /** Set only on a fork: this turn is a sibling at its parent. */
  readonly branchAt?: string | null;
  /** Reasoning to keep with the reply. Omitted when the model produced none. */
  readonly thinking?: readonly ThinkingPart[];
  /** Images attached to the user message, oldest first. Omitted when none. */
  readonly attachments?: readonly MessageAttachment[];
}

/** One ISO timestamp that sorts strictly after every existing message. */
function nextCreatedAt(messages: readonly Message[], now: Date): string {
  let latest = 0;
  for (const message of messages) {
    const parsed = Date.parse(message.createdAt);
    if (Number.isFinite(parsed)) latest = Math.max(latest, parsed);
  }

  return new Date(Math.max(now.getTime(), latest + 1)).toISOString();
}

/**
 * The fork of an existing turn: a sibling at the same branch point.
 *
 * The fork is ordered among its siblings by `branchAt`, so that timestamp has
 * to be the one `createMessage` gave the fork — `createdAt`, which is
 * `max(now, latest + 1)` and therefore still sorts after a turn written by a
 * device whose clock is ahead. A wall-clock `new Date()` would let the edit
 * sort before the turn it replaces; after a reload the reader would see the
 * pre-edit branch and the edit would read as reverted.
 */
export function createFork(
  conversation: Conversation,
  messages: readonly Message[],
  input: Omit<AppendInput, "branchAt">,
  now: Date = new Date()
): Message {
  const fork = createMessage(conversation, messages, input, now);
  return { ...fork, branchAt: fork.createdAt };
}

/** Builds one message with a timestamp that keeps append order stable. */
export function createMessage(
  conversation: Conversation,
  messages: readonly Message[],
  input: AppendInput,
  now: Date = new Date()
): Message {
  const parentId = input.parentId ?? null;
  const branchAt = input.branchAt ?? null;
  return {
    id: createId({ randomBytes: createRandomBytes() }),
    conversationId: conversation.id,
    role: input.role,
    text: input.text,
    createdAt: nextCreatedAt(messages, now),
    deviceId: input.deviceId,
    status: "complete",
    // Omitted when absent so a linear message keeps exactly the shape it had
    // before branches existed.
    ...(parentId === null ? {} : { parentId }),
    ...(branchAt === null ? {} : { branchAt }),
    // Thinking is a detail of this reply, not a second message. Absent when the
    // model produced none, so a plain turn keeps the shape it always had.
    ...(input.thinking === undefined || input.thinking.length === 0
      ? {}
      : { thinking: input.thinking }),
    ...(input.attachments === undefined || input.attachments.length === 0
      ? {}
      : { attachments: input.attachments })
  };
}

/**
 * Returns a new list with one message appended. The caller passes the result
 * back in next time; nothing is mutated.
 */
export function appendMessage(
  messages: readonly Message[],
  conversation: Conversation,
  input: AppendInput
): Message[] {
  return [...messages, createMessage(conversation, messages, input)];
}

/**
 * The derived title of a branch: the prompt at the branch point, unless that
 * prompt has no words or would repeat the parent's title. Two chats named
 * "Invoice subject" are indistinguishable in the sidebar, so a repeat gets a
 * suffix instead.
 */
function branchTitle(source: Conversation, path: readonly Message[]): string {
  let prompt: Message | undefined;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const turn = path[index];
    if (turn?.role === "user") {
      prompt = turn;
      break;
    }
  }

  const candidate = prompt === undefined ? "Untitled" : titleFromPrompt(prompt.text);
  return candidate === "Untitled" || candidate === source.title
    ? clampTitle(`${source.title} \u00b7 branch`)
    : candidate;
}

/**
 * A new conversation holding the chosen path, cut at the turn that was
 * branched from. `path` arrives already truncated — its last element is the
 * turn the reader pressed — so this cannot copy a turn they did not choose.
 *
 * The result is a snapshot, not a link: ids are fresh and every parent points
 * at the copy before it, so the original keeps every row and the two sides can
 * never edit each other. Timestamps are preserved because the words were said
 * then. Pin and archive state stay behind because the branch is a live chat,
 * not a second view of the old one.
 */
export function branchConversation(
  source: ConversationRecord,
  path: readonly Message[],
  now: Date
): ConversationRecord {
  if (path.length === 0) {
    throw new RangeError("A branch needs at least one message.");
  }

  const id = createId({ randomBytes: createRandomBytes() });
  const messages: Message[] = [];
  let parentId: string | null = null;

  for (const turn of path) {
    const copy: Message = {
      id: createId({ randomBytes: createRandomBytes() }),
      conversationId: id,
      role: turn.role,
      text: turn.text,
      createdAt: turn.createdAt,
      deviceId: turn.deviceId,
      status: turn.status,
      ...(turn.attachments === undefined ? {} : { attachments: turn.attachments }),
      // The first copy is a root: it continues nothing, so it must not be a
      // sibling of the origin's opening turn. `branchAt` is likewise absent on
      // every copy; it is a fork marker, not provenance for a whole chat.
      ...(parentId === null ? {} : { parentId })
    };
    messages.push(copy);
    parentId = copy.id;
  }

  return {
    id,
    title: branchTitle(source, path),
    model: source.model,
    createdAt: now.toISOString(),
    // Omitted when the source is ungrouped so the record keeps the shape a
    // conversation without a project already has.
    ...(source.projectId === null || source.projectId === undefined
      ? {}
      : { projectId: source.projectId }),
    forkedFromConversationId: source.id,
    forkedFromMessageId: path[path.length - 1].id,
    messages
  };
}

function compareTuples(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * The total order used for both rendering and context assembly. ISO 8601 UTC
 * strings sort lexicographically, and `id` makes the order total even when
 * two messages share a millisecond.
 */
export function compareMessages(a: Message, b: Message): number {
  return (
    compareTuples(a.createdAt, b.createdAt) ||
    compareTuples(a.deviceId, b.deviceId) ||
    compareTuples(a.id, b.id)
  );
}

export function orderedMessages(messages: readonly Message[]): Message[] {
  return [...messages].sort(compareMessages);
}

/**
 * The ASCII estimate: four UTF-16 units per token. English prose measures
 * about 4.5-5.1 characters per token with the o200k tokenizer gpt-oss uses,
 * so this is an upper bound for English. Dense ASCII such as base64 or
 * minified JSON measures lower (about 1.5 and 2.5 characters per token) and
 * can still need more tokens than this charges; the estimator cannot tell
 * those apart from prose without a tokenizer.
 */
const CHARACTERS_PER_TOKEN = 4;

/** Approximate chat-template framing per message: role marker and delimiters. */
const MESSAGE_OVERHEAD_TOKENS = 4;
/** A conservative per-image charge; Pi's own estimator uses 4,800 characters. */
export const CONTEXT_IMAGE_TOKENS = 1_200;

/**
 * Estimates tokens for one string as the larger of the ASCII rule and one
 * token per non-ASCII code point. CJK measures about 1.2 characters per token
 * and an emoji about one token, so counting UTF-16 units alone would
 * undercount both (an emoji is two units, or half a token, under the ASCII
 * rule). Iterating with `for...of` counts code points, not surrogate halves.
 *
 * The result is monotonic: appending text never lowers the estimate.
 */
export function estimateTokens(text: string): number {
  let nonAscii = 0;
  for (const character of text) {
    if ((character.codePointAt(0) ?? 0) > 0x7f) nonAscii += 1;
  }
  return Math.max(Math.ceil(text.length / CHARACTERS_PER_TOKEN), nonAscii);
}

function contentTokens(content: ContextMessage["content"]): number {
  if (typeof content === "string") return estimateTokens(content);
  let tokens = 0;
  for (const part of content) {
    tokens += part.type === "image_url" ? CONTEXT_IMAGE_TOKENS : estimateTokens(part.text);
  }
  return tokens;
}

function messageTokens(message: ContextMessage): number {
  return contentTokens(message.content) + MESSAGE_OVERHEAD_TOKENS;
}

function contextTokens(context: readonly ContextMessage[]): number {
  let tokens = 0;
  for (const message of context) tokens += messageTokens(message);
  return tokens;
}

/** A retained context window and what the budget did to it. */
export interface ContextWindow {
  readonly messages: readonly ContextMessage[];
  /** Messages removed from the start of the conversation. */
  readonly dropped: number;
  /** Estimated tokens in `messages`, including framing and any pinned instruction. */
  readonly estimatedTokens: number;
  /** True when the retained window, including a pinned instruction, exceeds the budget. */
  readonly overBudget: boolean;
}

function lastUserIndex(context: readonly ContextMessage[]): number {
  for (let index = context.length - 1; index >= 0; index -= 1) {
    if (context[index]?.role === "user") return index;
  }
  return -1;
}

/**
 * Splits off the leading system messages, which are pinned, from the
 * conversation that is budgeted. Only a prefix counts: this client never
 * produces a system message mid-transcript, and anything else stays in the
 * conversation so the trimming rule below is unchanged for it.
 */
function splitPinned(context: readonly ContextMessage[]): {
  readonly pinned: readonly ContextMessage[];
  readonly conversation: readonly ContextMessage[];
} {
  let start = 0;
  while (start < context.length && context[start]?.role === "system") start += 1;
  return { pinned: context.slice(0, start), conversation: context.slice(start) };
}

/**
 * Trims `context` to the newest messages that fit `budgetTokens`.
 *
 * A leading system instruction is pinned: it is always sent and never counted
 * against the budget, because it is an operating instruction rather than part
 * of the conversation. `dropped` therefore counts conversation messages only.
 * The caller's safety margin, not this budget, has to absorb the instruction;
 * `M1_INSTRUCTIONS_MAX` keeps it far inside that margin.
 *
 * The window grows backwards from the end, so the oldest messages are dropped
 * first. The final user turn is always retained, even when it alone exceeds
 * the budget: the request still carries the prompt and `overBudget` reports
 * the overflow instead of the caller sending an empty context. A window that
 * would open with an assistant reply drops that reply too, because a history
 * that starts with an answer is rejected by some servers and reads as a
 * mistake. A non-empty context never trims to nothing: when there is no user
 * turn to keep, the newest message is kept and `overBudget` is set. Same input
 * always produces the same window.
 */
export function budgetContext(
  context: readonly ContextMessage[],
  budgetTokens: number
): ContextWindow {
  const { pinned, conversation } = splitPinned(context);

  if (conversation.length === 0) {
    const messages = [...pinned];
    return {
      messages,
      dropped: 0,
      estimatedTokens: contextTokens(messages),
      overBudget: contextTokens(messages) > budgetTokens
    };
  }

  let start = conversation.length;
  let tokens = 0;

  for (let index = conversation.length - 1; index >= 0; index -= 1) {
    const cost = messageTokens(conversation[index]);
    if (tokens + cost > budgetTokens) break;
    tokens += cost;
    start = index;
  }

  // The final user turn is the prompt; keep it even when it is oversized.
  const prompt = lastUserIndex(conversation);
  if (prompt >= 0 && start > prompt) start = prompt;

  // Never open the retained window on an assistant reply.
  while (start < conversation.length && conversation[start]?.role === "assistant") start += 1;

  // A request must never carry an empty message list. The only way to reach an
  // empty window here is a context with no user turn at all; keep the newest
  // message and report the overflow rather than posting `messages: []`.
  const keptWithoutUser = start >= conversation.length;
  if (keptWithoutUser) start = conversation.length - 1;

  const retained = conversation.slice(start);
  const messages = [...pinned, ...retained];
  return {
    messages,
    dropped: start,
    estimatedTokens: contextTokens(messages),
    overBudget: keptWithoutUser || contextTokens(messages) > budgetTokens
  };
}

/**
 * The whole conversation, in order, as chat-completions messages, behind the
 * system instruction.
 *
 * The instruction is read at call time so the shipped default carries today's
 * date. It is trimmed and capped here as well as in storage, so a caller that
 * passes a raw string cannot send an oversized instruction. An empty
 * instruction, or an empty conversation, sends no system message at all. The
 * instruction is pinned and never counted against the budget, so truncation
 * cannot remove it.
 */
export function buildContext(
  messages: readonly Message[],
  budgetTokens?: undefined,
  instruction?: string,
  memoryBlock?: string
): ContextMessage[];
/** The whole conversation trimmed to `budgetTokens`, with a drop report. */
export function buildContext(
  messages: readonly Message[],
  budgetTokens: number,
  instruction?: string,
  memoryBlock?: string
): ContextWindow;
export function buildContext(
  messages: readonly Message[],
  budgetTokens?: number,
  instruction: string = systemInstruction(),
  memoryBlock: string = ""
): ContextMessage[] | ContextWindow {
  const conversation = orderedMessages(messages).map((message) => ({
    role: message.role,
    content: message.text
  }));
  const content = composeSystemMessage(instruction, memoryBlock);
  const pinned: ContextMessage[] =
    content === "" || conversation.length === 0 ? [] : [{ role: "system", content }];
  const context = [...pinned, ...conversation];

  return budgetTokens === undefined ? context : budgetContext(context, budgetTokens);
}

/** The image subset the context builder needs; `LocalPhoto` satisfies it. */
export interface ContextPhoto {
  readonly type: "image/png" | "image/jpeg" | "image/webp";
  readonly data: string;
}

/**
 * Builds the conversation context with locally stored photos for the user
 * turns that have them. Only user messages can carry image parts. When the
 * base64 total would leave too little room under the sealed request cap, older
 * photos are left out first; the newest turn always keeps its photos.
 */
export function buildContextWithPhotos(
  messages: readonly Message[],
  photosByMessageId: ReadonlyMap<string, readonly ContextPhoto[]>,
  instruction: string = systemInstruction(),
  memoryBlock: string = ""
): ContextMessage[] {
  const ordered = orderedMessages(messages);
  const content = composeSystemMessage(instruction, memoryBlock);
  const includePhotos = new Set<string>();
  let base64Total = 0;

  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const message = ordered[index];
    if (message === undefined || message.role !== "user") continue;
    const photos = photosByMessageId.get(message.id);
    if (photos === undefined || photos.length === 0) continue;
    const total = photos.reduce((sum, photo) => sum + photo.data.length, 0);
    if (includePhotos.size > 0 && base64Total + total > 2_600_000) continue;
    includePhotos.add(message.id);
    base64Total += total;
  }

  const conversation: ContextMessage[] = ordered.map((message) => {
    const photos = message.role === "user" ? photosByMessageId.get(message.id) : undefined;
    if (photos === undefined || photos.length === 0 || !includePhotos.has(message.id)) {
      return { role: message.role, content: message.text };
    }
    return {
      role: message.role,
      content: [
        { type: "text", text: message.text },
        ...photos.map((photo) => ({
          type: "image_url" as const,
          image_url: { url: `data:${photo.type};base64,${photo.data}` }
        }))
      ]
    };
  });
  const pinned: ContextMessage[] =
    content === "" || conversation.length === 0 ? [] : [{ role: "system", content }];
  return [...pinned, ...conversation];
}

const TITLE_MAX = 48;
/** The conversation title column's limit. */
const TITLE_COLUMN_MAX = 100;

/**
 * Keeps a derived title inside what the title column accepts. Only the
 * `${source.title} · branch` fallback can reach this: a source title may
 * already be 100 characters, and the suffix must not push it over.
 */
function clampTitle(title: string): string {
  if (title.length <= TITLE_COLUMN_MAX) return title;
  return `${title.slice(0, TITLE_COLUMN_MAX - 1).trimEnd()}\u2026`;
}

/** Collapses whitespace and truncates the first user message into a title. */
export function titleFromPrompt(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed === "") return "Untitled";
  if (collapsed.length <= TITLE_MAX) return collapsed;
  return `${collapsed.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}
