/**
 * The composer's send queue.
 *
 * A message typed while a reply is streaming is not sent: it waits here, in
 * order, and drains as each reply finishes. The queue is draft state, not
 * transcript state — nothing in this module creates a `Message`, and a queued
 * item has no transcript id, timestamp, or bubble. That separation is the whole
 * honesty of the feature: what is queued is visibly not what has been sent.
 */

import type { M1ThinkingChoice } from "./thinking";

export interface M1QueuedMessage {
  readonly id: string;
  readonly text: string;
  /**
   * The thinking choice at the moment this message was queued. A later change
   * to the composer's control applies to the next message, not to text already
   * waiting in line.
   */
  readonly thinking?: M1ThinkingChoice;
}

/**
 * `sending`  a reply is arriving and the queue will drain after it;
 * `paused`   Stop, a timeout, or a failed queued send stopped the drain.
 */
export type M1QueueState = "sending" | "paused";

/** Everything the composer needs to render and operate the queue. */
export interface M1QueueControls {
  readonly items: readonly M1QueuedMessage[];
  readonly state: M1QueueState;
  /** A queued send failed. The text is still queued. */
  readonly error: string | null;
  /**
   * The draft has text and a reply is streaming, so Enter queues it. A staged
   * document rides along inside that message; a document alone is not a
   * message and is never queued without a typed prompt.
   */
  readonly canQueue: boolean;
  /** Queues the finished message, including any staged document's text. */
  onQueue: (message: string) => void;
  onRemove: (id: string) => void;
  onResume: () => void;
}

/**
 * The queued message could not be stored, so it never left this device. The
 * item stays at the head of the queue: the text the user typed is not lost and
 * resume retries it.
 */
export const M1_QUEUE_SAVE_FAILURE =
  "This message couldn't be saved, so it wasn't sent. It is still queued.";

/**
 * Shown when a conversation change is refused because the queue still holds
 * text. The queue is never dropped in silence: the user is told what is
 * waiting and how to clear it.
 */
export const M1_QUEUE_SWITCH_NOTICE =
  "Queued messages are waiting above the composer. Send or remove them before changing conversations.";

/** The live-region announcement. Only the count changes; typing never does. */
export function queueAnnouncement(count: number): string {
  if (count <= 0) return "";
  return count === 1 ? "1 message queued" : `${count} messages queued`;
}

/** The visible caption: the count and what the queue is doing right now. */
export function queueCaption(count: number, state: M1QueueState): string {
  const base = queueAnnouncement(count);
  if (state === "paused") return `${base} · paused`;
  return `${base} · sends in order after each reply`;
}

export function appendQueued(
  queue: readonly M1QueuedMessage[],
  item: M1QueuedMessage
): readonly M1QueuedMessage[] {
  return [...queue, item];
}

export function removeQueued(
  queue: readonly M1QueuedMessage[],
  id: string
): readonly M1QueuedMessage[] {
  return queue.filter((item) => item.id !== id);
}
