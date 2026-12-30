export interface StreamTextStore {
  /** Subscribe to pacer paints. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** The text currently painted in the live reply. */
  getText(): string;
  /** Stable false/true snapshot used to mount the live turn once. */
  hasVisibleText(): boolean;
  /** Replaces the painted text and wakes only subscribers whose snapshot moved. */
  setText(text: string): void;
}

/**
 * Holds the live reply outside React state so a 60fps reveal repaints the
 * streaming Markdown leaf, not the chat shell and every stored turn around it.
 */
export function createStreamTextStore(): StreamTextStore {
  let text = "";
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getText() {
      return text;
    },
    hasVisibleText() {
      return text.trim() !== "";
    },
    setText(next) {
      if (next === text) return;
      text = next;
      for (const listener of [...listeners]) listener();
    }
  };
}
