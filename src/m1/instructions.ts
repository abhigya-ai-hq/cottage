/**
 * The instruction M1 sends ahead of a conversation, and where the user's
 * override for it lives.
 *
 * An instruction belongs to the browser profile, not to an account: the
 * override is one namespaced `localStorage` value, it never syncs, and it is
 * cleared when the user signs out. The text is never logged and never leaves
 * the device except as the leading system message of an inference request.
 *
 * Storage holds a small tagged record rather than a bare string so that "use
 * the default" and "send nothing" stay distinct: an absent or unreadable value
 * only means the former. A malformed value reads as the default instead of
 * throwing, because a chat send must not fail on a broken preference.
 */

export const M1_INSTRUCTIONS_STORAGE_KEY = "cottage.m1.instructions.v1";

/** Hard cap on one instruction. The settings textarea enforces the same value. */
export const M1_INSTRUCTIONS_MAX = 2000;

/**
 * The shipped instruction. `{date}` is replaced with the local date each time
 * the instruction is built, so a stored copy never carries a stale day.
 */
const DEFAULT_TEMPLATE =
  "Today is {date}. Be direct and concise, and say when you are uncertain rather than guessing.";

/** What to send: the shipped default, nothing, or the user's own text. */
export type M1Instructions =
  | { readonly kind: "default" }
  | { readonly kind: "none" }
  | { readonly kind: "custom"; readonly text: string };

/** The only storage operations this module needs. */
export type InstructionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** `localStorage`, or null when there is none and when reading it throws. */
function defaultStorage(): InstructionStorage | null {
  try {
    return (globalThis as { readonly localStorage?: InstructionStorage }).localStorage ?? null;
  } catch {
    // A blocked or disabled store can throw on access, not only on write.
    return null;
  }
}

/**
 * The local calendar date. `toISOString` would report the UTC day, which is
 * the wrong "today" for a user in the evening west of Greenwich.
 */
function localDate(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/** The shipped instruction for one day, with the date filled in. */
export function defaultInstruction(now: Date = new Date()): string {
  return DEFAULT_TEMPLATE.replace("{date}", localDate(now));
}

/**
 * Trims and caps one instruction. The cap counts code points, not UTF-16
 * units, so a surrogate pair at the boundary is never split in half. Callers
 * that accept a raw string (the context builder, storage) both go through
 * here, so no path can send or store an oversized instruction.
 */
export function capInstructionText(text: string): string {
  const trimmed = text.trim();
  const points = Array.from(trimmed);
  if (points.length <= M1_INSTRUCTIONS_MAX) return trimmed;
  return points.slice(0, M1_INSTRUCTIONS_MAX).join("");
}

/**
 * One canonical form: a custom instruction is trimmed and capped, and text
 * that trims to nothing becomes "none" rather than an empty system message.
 */
function normalise(state: M1Instructions): M1Instructions {
  if (state.kind !== "custom") return state;
  const text = capInstructionText(state.text);
  return text === "" ? { kind: "none" } : { kind: "custom", text };
}

/** The stored preference, falling back to the default for anything unreadable. */
export function readInstructions(
  storage: InstructionStorage | null = defaultStorage()
): M1Instructions {
  if (storage === null) return { kind: "default" };

  let raw: string | null;
  try {
    raw = storage.getItem(M1_INSTRUCTIONS_STORAGE_KEY);
  } catch {
    return { kind: "default" };
  }
  if (raw === null) return { kind: "default" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "default" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "default" };
  }

  const record = parsed as { readonly kind?: unknown; readonly text?: unknown };
  if (record.kind === "none") return { kind: "none" };
  if (record.kind === "custom" && typeof record.text === "string") {
    return normalise({ kind: "custom", text: record.text });
  }
  return { kind: "default" };
}

/**
 * Persists one preference and reports whether it reached the store. A blocked
 * store, a quota error, or a missing store leaves the previous value in place;
 * the caller is expected to say so rather than claim a save that did not happen.
 */
export function writeInstructions(
  state: M1Instructions,
  storage: InstructionStorage | null = defaultStorage()
): boolean {
  if (storage === null) return false;

  const next = normalise(state);
  const value = next.kind === "custom" ? { kind: next.kind, text: next.text } : { kind: next.kind };

  try {
    storage.setItem(M1_INSTRUCTIONS_STORAGE_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Removes the override, so the shipped default is used again. */
export function clearInstructions(storage: InstructionStorage | null = defaultStorage()): boolean {
  if (storage === null) return false;

  try {
    storage.removeItem(M1_INSTRUCTIONS_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** The text this preference stands for; "" when the user turned instructions off. */
export function instructionText(state: M1Instructions, now: Date = new Date()): string {
  if (state.kind === "custom") return state.text;
  if (state.kind === "none") return "";
  return defaultInstruction(now);
}

/** The system instruction to send right now; "" when nothing should be sent. */
export function systemInstruction(
  now: Date = new Date(),
  storage: InstructionStorage | null = defaultStorage()
): string {
  return instructionText(readInstructions(storage), now);
}
