import type { WorkspaceDevice } from "./workspaceAccess";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

function parseLastSeen(value: string): Date | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Compact elapsed time, e.g. `just now`, `12m ago`, `3w ago`, `5mo ago`. */
export function relativeLastSeen(value: string, nowMs: number = Date.now()): string {
  const date = parseLastSeen(value);
  if (date === null) return "unknown";
  const elapsed = Math.max(0, nowMs - date.getTime());
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  if (elapsed < WEEK) return `${Math.floor(elapsed / DAY)}d ago`;
  if (elapsed < MONTH) return `${Math.floor(elapsed / WEEK)}w ago`;
  if (elapsed < YEAR) return `${Math.floor(elapsed / MONTH)}mo ago`;
  return `${Math.floor(elapsed / YEAR)}y ago`;
}

export function fullLastSeen(value: string): string {
  const date = parseLastSeen(value);
  if (date === null) return "unknown";
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/** Newest first; unparseable timestamps sort last. */
export function sortWorkspaceDevices(
  devices: readonly WorkspaceDevice[]
): readonly WorkspaceDevice[] {
  return [...devices].sort((a, b) => {
    const aTime = parseLastSeen(a.lastSeenAt)?.getTime() ?? -Infinity;
    const bTime = parseLastSeen(b.lastSeenAt)?.getTime() ?? -Infinity;
    return bTime - aTime;
  });
}

export function hasValidLastSeen(value: string): boolean {
  return parseLastSeen(value) !== null;
}
