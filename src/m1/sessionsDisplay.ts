/**
 * Presentation helpers for session rows. Kept out of the page component so the
 * raw user agent stays a parsing detail: the UI only ever receives a short
 * device label and a localized date.
 */

import type { SessionSummary } from "@/adapters/better-auth/sessions";
import { describeSessionDevice, describeUserAgent } from "./deviceLabel";

// The parser is shared with the device table, which labels the row an install
// writes about itself. Kept exported here because the sessions page and its
// tests import it from this display module.
export { describeSessionDevice, describeUserAgent };

const DATE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});

export function formatSessionDate(value: string | null): string {
  if (value === null) return "Unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  try {
    return DATE_FORMATTER.format(date);
  } catch {
    return "Unknown";
  }
}

function dateValue(value: string | null): number {
  if (value === null) return 0;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

/** Current device first, then most recently active. */
export function sortSessions(sessions: readonly SessionSummary[]): readonly SessionSummary[] {
  return [...sessions].sort((left, right) => {
    if (left.current !== right.current) return left.current ? -1 : 1;
    return (
      dateValue(right.updatedAt ?? right.createdAt) - dateValue(left.updatedAt ?? left.createdAt)
    );
  });
}
