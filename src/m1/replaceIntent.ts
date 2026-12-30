/**
 * Explicit reset intent.
 *
 * A start-over deletes the local owner and creates a new one. The control plane
 * still holds the account's current key and refuses a `register` pass for an
 * unseen key, so the next admission must ask for a `replace` pass. That intent
 * is user-confirmed, never inferred: normal onboarding, device linking, device
 * removal, recovery-key restore, and a first-ever account never set it.
 *
 * It is stored in sessionStorage under the signed-in account so a reload
 * between the start-over and the new admission does not lose it. Only the user
 * id and the removed owner id are stored; no secret material is written.
 */

const STORAGE_PREFIX = "m1:replace-intent:";

export interface ReplaceIntent {
  readonly userId: string;
  /**
   * The owner registration this reset replaces, when it was still readable. A
   * corrupt record has no owner id, so the next owner is the replacement.
   */
  readonly previousOwnerId: string | null;
}

function sessionStore(): Storage | null {
  try {
    return (globalThis as { readonly sessionStorage?: Storage }).sessionStorage ?? null;
  } catch {
    // Access to sessionStorage can throw when storage is blocked.
    return null;
  }
}

function replaceIntentKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

export function readReplaceIntent(userId: string): ReplaceIntent | null {
  const store = sessionStore();
  if (store === null) return null;
  let raw: string | null;
  try {
    raw = store.getItem(replaceIntentKey(userId));
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as { readonly userId?: unknown; readonly previousOwnerId?: unknown };
    if (record.userId !== userId) return null;
    if (record.previousOwnerId !== null && typeof record.previousOwnerId !== "string") return null;
    return { userId, previousOwnerId: record.previousOwnerId };
  } catch {
    return null;
  }
}

export function writeReplaceIntent(intent: ReplaceIntent): void {
  const store = sessionStore();
  if (store === null) return;
  try {
    store.setItem(
      replaceIntentKey(intent.userId),
      JSON.stringify({ userId: intent.userId, previousOwnerId: intent.previousOwnerId })
    );
  } catch {
    // A storage quota or privacy-mode failure must not break start over; the
    // admission then reports `replace-required` with an explicit retry.
  }
}

export function clearReplaceIntent(userId: string): void {
  const store = sessionStore();
  if (store === null) return;
  try {
    store.removeItem(replaceIntentKey(userId));
  } catch {
    // Nothing to do: a stale intent is scoped to this account and is consumed
    // by the next successful admission.
  }
}

/**
 * A pending reset applies only to a new owner. Restoring the account it
 * replaced (a recovery-key restore of the same owner) must not replace it.
 */
export function replaceIntentApplies(intent: ReplaceIntent, ownerId: string): boolean {
  return intent.previousOwnerId === null || intent.previousOwnerId !== ownerId;
}
