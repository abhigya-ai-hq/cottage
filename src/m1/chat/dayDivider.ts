import type { Message } from "../session";

export interface M1MessageDay {
  /** `YYYY-MM-DD` in local time; `"unknown"` when a message has no valid date. */
  key: string;
  /** `Today`, `Yesterday`, `27 Nov`; empty when the date is invalid. */
  label: string;
  messages: readonly Message[];
}

const UNKNOWN_DAY_KEY = "unknown";

function pad(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * The local calendar day for one message timestamp. Invalid or missing ISO
 * strings return `null`, so the transcript can keep the message and simply
 * skip its divider.
 */
export function formatMessageDay(iso: string, now: Date): { key: string; label: string } | null {
  const parsed = new Date(iso);
  if (!Number.isFinite(parsed.getTime())) return null;

  const key = localDayKey(parsed);
  const dayStart = startOfLocalDay(parsed);
  const todayStart = startOfLocalDay(now);
  const yesterdayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);

  if (dayStart.getTime() === todayStart.getTime()) {
    return { key, label: "Today" };
  }

  if (dayStart.getTime() === yesterdayStart.getTime()) {
    return { key, label: "Yesterday" };
  }

  return {
    key,
    label: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(parsed)
  };
}

/**
 * The day a turn belongs to.
 *
 * A regenerated reply is a new version of an answer, not a new exchange. Its
 * fork is written now, but the reader is still reading the exchange that began
 * on the prompt's day, so the reply joins that day instead of drawing a folio
 * between a prompt and its own answer. A normal reply that crosses midnight
 * still opens a day: there the time boundary is the news.
 */
function dayFor(
  message: Message,
  previous: Message | undefined,
  now: Date
): { key: string; label: string } | null {
  const own = formatMessageDay(message.createdAt, now);
  if (message.role !== "assistant" || message.branchAt == null) return own;
  if (previous === undefined || previous.role !== "user") return own;
  return formatMessageDay(previous.createdAt, now) ?? own;
}

/**
 * Groups an already ordered transcript by local calendar day, preserving the
 * existing order inside each group. A message with an invalid date joins the
 * current group with no label (or starts a leading `unknown` group), so it is
 * never dropped from the transcript.
 */
export function groupMessagesByDay(messages: readonly Message[], now: Date): M1MessageDay[] {
  const groups: { key: string; label: string; messages: Message[] }[] = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const day = dayFor(message, messages[index - 1], now);
    const last = groups[groups.length - 1];

    if (day === null) {
      if (last !== undefined) {
        last.messages.push(message);
      } else {
        groups.push({ key: UNKNOWN_DAY_KEY, label: "", messages: [message] });
      }
      continue;
    }

    if (last !== undefined && last.key === day.key) {
      last.messages.push(message);
    } else {
      groups.push({ key: day.key, label: day.label, messages: [message] });
    }
  }

  return groups;
}
