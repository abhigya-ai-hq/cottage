/**
 * Entry helper for the approving side of device linking.
 *
 * The approving screen needs the Account Secret and the link client, so the
 * composition root (`M1App`) owns it. The only menu a signed-in user can reach
 * is rendered inside `M1Chat`, which is a separate surface. This module is the
 * seam between the two: `M1App` registers an opener while a ready workspace is
 * mounted, the settings row asks for it, and the row is hidden when nothing can
 * open the screen. That keeps the row a real action instead of a dead control
 * in stories or tests that render the sheet without a composition root.
 *
 * The seam is deliberately small and React-free so startup can import it
 * without pulling the screen into the initial bundle.
 */

export type AddDeviceOpener = (returnFocus: HTMLElement | null) => void;

let opener: AddDeviceOpener | null = null;
const availabilityListeners = new Set<() => void>();

function notifyAvailability(): void {
  for (const listener of availabilityListeners) listener();
}

/**
 * Registers the opener owned by the mounted composition root. Returns an
 * unregister function; the last registration wins because a running app has
 * exactly one composition root.
 */
export function registerAddDeviceOpener(next: AddDeviceOpener): () => void {
  opener = next;
  notifyAvailability();
  return () => {
    if (opener !== next) return;
    opener = null;
    notifyAvailability();
  };
}

/**
 * Opens the approving screen and hands it the element that should get focus
 * back when the screen closes. A no-op when no composition root is mounted.
 */
export function requestAddDevice(returnFocus: HTMLElement | null = null): void {
  opener?.(returnFocus);
}

export function isAddDeviceAvailable(): boolean {
  return opener !== null;
}

export function subscribeAddDeviceAvailability(listener: () => void): () => void {
  availabilityListeners.add(listener);
  return () => {
    availabilityListeners.delete(listener);
  };
}
