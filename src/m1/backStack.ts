/**
 * The app's own Back stack.
 *
 * On Android the system Back gesture is a UI event, not a navigation: the
 * native listener (`src/platform/nativeBack.ts`) closes the top open surface
 * and exits only when nothing is registered. This module holds those closers,
 * last in first out, so the listener never has to read WebView history.
 *
 * React-free and DOM-free: surfaces register through `useBackDismiss`, and a
 * test can drive the same stack without a renderer.
 */

export interface BackStack {
  /** Registers a close. The returned function unregisters it, once. */
  push(close: () => void): () => void;
  /** Closes the top surface. False when the stack is empty. */
  back(): boolean;
  size(): number;
}

export function createBackStack(): BackStack {
  const entries: Array<{ readonly id: number; readonly close: () => void }> = [];
  let nextId = 1;

  return {
    push(close) {
      const id = nextId;
      nextId += 1;
      entries.push({ id, close });

      let registered = true;
      return () => {
        if (!registered) return;
        registered = false;
        const at = entries.findIndex((entry) => entry.id === id);
        if (at !== -1) entries.splice(at, 1);
      };
    },

    back() {
      const top = entries.pop();
      if (top === undefined) return false;
      top.close();
      return true;
    },

    size() {
      return entries.length;
    }
  };
}

/** The app's stack, shared by every surface. */
export const appBackStack = createBackStack();
