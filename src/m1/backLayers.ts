/**
 * The system Back gesture, routed to the topmost surface.
 *
 * On Android the native shell owns Back (`src/platform/nativeBack.ts`): it
 * closes the top surface from `appBackStack` and exits only when nothing is
 * open. Each surface registers one close while it is open and drops it when it
 * closes.
 *
 * Nothing consumes the stack on web and desktop, so a layer there is inert —
 * the browser owns Back and no native listener is installed.
 */
import { useEffect, useRef } from "react";
import { appBackStack } from "./backStack";

/**
 * Closes `onClose` when Back reaches this surface, and unregisters on close or
 * unmount. Call it with the surface's own open flag so the layer exists exactly
 * while the surface is open. The callback lives in a ref, because call sites
 * pass an inline lambda and the layer must not be rewritten every render.
 */
export function useBackDismiss(open: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    return appBackStack.push(() => closeRef.current());
  }, [open]);
}
