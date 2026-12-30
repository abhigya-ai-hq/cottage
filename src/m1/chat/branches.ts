/**
 * The branch tree behind a transcript.
 *
 * A conversation is a tree, not a list. Editing a user turn adds a sibling
 * instead of overwriting the answer that followed it, so the older direction
 * stays readable. `parentId` names the message a turn continues; a turn with
 * siblings is a branch point, and the transcript shows exactly one path
 * through the tree.
 *
 * Everything here is a pure function of the stored messages plus the reader's
 * choice. Nothing is written: which branch is on screen is a view, not history.
 */

import { compareMessages, type Message } from "../session";

/**
 * The bucket for a turn that continues nothing: the first turn of a
 * conversation, or the fork of one. Message ids are random, so this literal
 * cannot collide with one.
 */
export const BRANCH_ROOT = "root";

/** One turn on the active path, with its place among its siblings. */
export interface BranchTurn {
  readonly message: Message;
  /** 1-based position among the siblings this turn belongs to. */
  readonly index: number;
  /** How many siblings share this turn's branch point. */
  readonly count: number;
  /** Every sibling id in branch order; the active turn is at `index - 1`. */
  readonly siblings: readonly string[];
  /** The bucket this turn was chosen from: its parent's id, or `BRANCH_ROOT`. */
  readonly parentKey: string;
}

/** Which sibling to follow at each branch point. Ids only; never stored. */
export type BranchChoice = Readonly<Record<string, string>>;

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * When a turn took its place among its siblings. A fork records `branchAt` —
 * the timestamp it was stored with, which is `max(now, latest + 1)` — because
 * the turn it replaces is older and a device clock is not trusted. Every other
 * turn sorts by its own creation time, which is the order it was written in.
 */
function branchMoment(message: Message): string {
  return message.branchAt ?? message.createdAt;
}

/** Sibling order: fork time, then the transcript's own total order. */
function compareBranches(a: Message, b: Message): number {
  return (
    compareText(branchMoment(a), branchMoment(b)) ||
    compareText(a.deviceId, b.deviceId) ||
    compareText(a.id, b.id)
  );
}

/**
 * The parent of every message, with the one inference older rows need.
 *
 * A row written before branches existed has no `parentId` and no `branchAt`,
 * so it continues the turn stored before it: that is exactly the transcript
 * the build that wrote it displayed. A fork of the first turn also has no
 * parent, and its `branchAt` is what says it is a genuine root rather than a
 * legacy row.
 *
 * A parent id that names no live message — deleted here, or not synced yet —
 * cannot be followed. The turn keeps its place after the live turn stored
 * before it, which is the transcript it belonged to, instead of being promoted
 * to a root and claiming to be another version of an unrelated opening
 * prompt. When the parent syncs later the real edge applies again.
 *
 * A tree where every row names a live parent has no root at all, so the walk
 * would render nothing. The oldest row is read as a root instead: a damaged
 * cycle shows the messages rather than a blank page.
 */
function parentIds(messages: readonly Message[]): Map<string, string | null> {
  const live = new Set(messages.map((message) => message.id));
  const parents = new Map<string, string | null>();
  let previous: string | null = null;
  let hasRoot = false;

  for (const message of [...messages].sort(compareMessages)) {
    const declared = message.parentId ?? null;
    const legacy = declared === null && (message.branchAt ?? null) === null;
    const parent =
      declared !== null
        ? live.has(declared)
          ? declared
          : previous
        : legacy
          ? previous
          : null;
    parents.set(message.id, parent);
    if (parent === null) hasRoot = true;
    previous = message.id;
  }

  if (!hasRoot && parents.size > 0) {
    const oldest = parents.keys().next().value;
    if (oldest !== undefined) parents.set(oldest, null);
  }

  return parents;
}

/**
 * The one path the transcript shows.
 *
 * Each branch point follows the reader's choice, or the last sibling when
 * there is none: the newest fork is the default, so the edit just made is the
 * one on screen. A parent chain that loops cannot hang the walk; the turn that
 * would repeat ends it instead.
 */
export function branchPath(
  messages: readonly Message[],
  choice: BranchChoice = {}
): readonly BranchTurn[] {
  const parents = parentIds(messages);
  const children = new Map<string, Message[]>();
  for (const message of messages) {
    const key = parents.get(message.id) ?? BRANCH_ROOT;
    const bucket = children.get(key);
    if (bucket === undefined) children.set(key, [message]);
    else bucket.push(message);
  }
  for (const bucket of children.values()) bucket.sort(compareBranches);

  const path: BranchTurn[] = [];
  const visited = new Set<string>();
  let key = BRANCH_ROOT;

  for (;;) {
    const bucket = children.get(key);
    if (bucket === undefined || bucket.length === 0) break;

    const chosen =
      bucket.find((message) => message.id === choice[key]) ?? bucket[bucket.length - 1];
    if (visited.has(chosen.id)) break;
    visited.add(chosen.id);

    const index = bucket.indexOf(chosen);
    path.push({
      message: chosen,
      index: index + 1,
      count: bucket.length,
      siblings: bucket.map((message) => message.id),
      parentKey: key
    });
    key = chosen.id;
  }

  return path;
}

/** Records one branch choice. The same object comes back when nothing changed. */
export function chooseBranch(
  choice: BranchChoice,
  parentKey: string,
  messageId: string
): BranchChoice {
  return choice[parentKey] === messageId ? choice : { ...choice, [parentKey]: messageId };
}

/** The first line of a turn or title, or `Untitled` when there is none. */
export function firstLine(text: string): string {
  const line = text.split("\n")[0]?.trim() ?? "";
  return line === "" ? "Untitled" : line;
}

/**
 * Whether the transcript has a version group at all, from the same buckets the
 * path walk uses. The header reads this so it cannot open a panel the panel
 * would render empty: a stale `branchAt` whose sibling is gone is not a group.
 */
export function hasBranchPoint(messages: readonly Message[]): boolean {
  if (messages.length < 2) return false;
  const parents = parentIds(messages);
  const seen = new Set<string>();
  for (const message of messages) {
    const key = parents.get(message.id) ?? BRANCH_ROOT;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}
