/**
 * Entry helper for the Devices destination.
 *
 * Device notices and account actions are owned by `M1App`, while the Destinations
 * rail and its pages are owned by `M1Chat`. This module is the seam between
 * them: `M1Chat` registers an opener while mounted, and a caller asks for the
 * Devices page without knowing which surface renders it. A no-op when no shell
 * is mounted.
 *
 * The seam is deliberately small and React-free so startup can import it
 * without pulling the page into the initial bundle.
 */

export type DevicesOpener = () => void;

let opener: DevicesOpener | null = null;

/**
 * Registers the opener owned by the mounted shell. Returns an unregister
 * function; the last registration wins because a running app has exactly one
 * shell.
 */
export function registerDevicesOpener(next: DevicesOpener): () => void {
  opener = next;
  return () => {
    if (opener !== next) return;
    opener = null;
  };
}

/** Opens the Devices destination. A no-op when no shell is mounted. */
export function openDevices(): void {
  opener?.();
}
