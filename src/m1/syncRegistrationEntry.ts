/**
 * Entry helper for the account's sync registration.
 *
 * The confirmation needs the signed-in account and arms the replace intent, so
 * the composition root (`M1App`) owns it. The settings row lives inside
 * `M1Chat`, a separate surface. This module is the seam between them:
 * `M1App` registers an opener while a ready workspace is mounted, the settings
 * row asks for it, and the row is hidden when nothing can open the dialog.
 *
 * The snapshot also carries whether this device currently needs the action
 * (`replace-required` from admission) so the Devices tab can state the real
 * condition instead of showing a generic row.
 *
 * The seam is deliberately small and React-free so startup can import it
 * without pulling the dialog into the initial bundle.
 */

export type SyncRegistrationSummary = {
  readonly available: boolean;
  readonly needsAction: boolean;
};

export type SyncRegistrationOpener = (returnFocus: HTMLElement | null) => void;

const UNAVAILABLE: SyncRegistrationSummary = Object.freeze({
  available: false,
  needsAction: false
});

let opener: SyncRegistrationOpener | null = null;
let actionNeeded = false;
let snapshot: SyncRegistrationSummary = UNAVAILABLE;
const listeners = new Set<() => void>();

function refresh(): void {
  const available = opener !== null;
  const next: SyncRegistrationSummary = Object.freeze({
    available,
    needsAction: available && actionNeeded
  });
  if (next.available === snapshot.available && next.needsAction === snapshot.needsAction) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

/**
 * Registers the opener owned by the mounted composition root. Returns an
 * unregister function; the last registration wins because a running app has
 * exactly one composition root.
 */
export function registerSyncRegistrationOpener(
  next: SyncRegistrationOpener,
  needsAction: boolean
): () => void {
  opener = next;
  actionNeeded = needsAction;
  refresh();
  return () => {
    if (opener !== next) return;
    opener = null;
    actionNeeded = false;
    refresh();
  };
}

/**
 * Opens the confirmation dialog and hands it the element that should get focus
 * back when the dialog closes. A no-op when no composition root is mounted.
 */
export function requestSyncRegistration(returnFocus: HTMLElement | null = null): void {
  opener?.(returnFocus);
}

export function getSyncRegistrationSnapshot(): SyncRegistrationSummary {
  return snapshot;
}

export function getUnavailableSyncRegistrationSnapshot(): SyncRegistrationSummary {
  return UNAVAILABLE;
}

export function subscribeSyncRegistration(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
