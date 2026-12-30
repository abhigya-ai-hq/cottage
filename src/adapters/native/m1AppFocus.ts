/**
 * Foreground state for the native shell.
 *
 * The browser leg leaves the app, and the Google callback may never arrive — a
 * closed tab, a refused redirect, or a failed App Link verification. Two
 * independent signals report the return, and the caller sees both edges of
 * each so it decides when a return is real:
 *
 * - The Tauri window focus event. This is the desktop path, and it is the one
 *   the webview may not get on Android resume.
 * - `document.visibilitychange`. An Android Custom Tab is a separate activity,
 *   so the WebView behind it is hidden and the document becomes `hidden`; the
 *   return shows the WebView again and the document becomes `visible`. A
 *   platform that never hides the WebView emits nothing here, so this signal
 *   can only miss a return — it cannot invent one.
 *
 * Neither source reports its state at subscription as a foreground edge: a
 * synthetic first `true` would let a stray focus gain cancel a sign-in the user
 * never left. Window events need no capability beyond `core:default`.
 */

export type AppFocusSource = {
  /** Arms focus delivery; the returned function stops it. */
  watch(handler: (focused: boolean) => void): Promise<() => void>;
};

/** The document fields the visibility source reads; narrowed for tests. */
export interface VisibilityDocument {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/**
 * The document-backed source: `hidden` → `visible` is a real return edge.
 *
 * A document already hidden when the watcher arms is reported once as `false`:
 * the Custom Tab launch raced the arm, and the WebView genuinely is off screen.
 * An already-visible document reports nothing, so there is no first edge.
 */
export function visibilityAppFocusSource(
  doc: VisibilityDocument | undefined = typeof document === "undefined" ? undefined : document
): AppFocusSource {
  return {
    async watch(handler: (focused: boolean) => void): Promise<() => void> {
      if (doc === undefined) return () => {};
      const hidden = (): boolean => doc.visibilityState !== "visible";
      const onChange = (): void => handler(!hidden());
      doc.addEventListener("visibilitychange", onChange);
      if (hidden()) handler(false);
      return () => doc.removeEventListener("visibilitychange", onChange);
    }
  };
}

/**
 * One watcher over several sources. A source that cannot arm is dropped instead
 * of taking the rest down with it, and a hung bridge neither stops the others
 * nor withholds the stopper: every stop is registered as it arrives, and one
 * that lands after the caller stopped is applied at once.
 */
export function mergedAppFocusSource(...sources: AppFocusSource[]): AppFocusSource {
  return {
    async watch(handler: (focused: boolean) => void): Promise<() => void> {
      const stops: Array<() => void> = [];
      let stopped = false;
      const keep = (stop: () => void): void => {
        if (stopped) {
          stop();
          return;
        }
        stops.push(stop);
      };
      for (const source of sources) {
        void source.watch(handler).then(keep, () => {});
      }
      return () => {
        stopped = true;
        for (const stop of stops) stop();
      };
    }
  };
}

/** The Tauri window's focus change event; needs no extra capability. */
function tauriWindowFocusSource(): AppFocusSource {
  return {
    async watch(handler: (focused: boolean) => void): Promise<() => void> {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return getCurrentWindow().onFocusChanged(({ payload }) => handler(payload));
    }
  };
}

/** The shell's source: window focus plus the document's visibility. */
export function tauriAppFocusSource(): AppFocusSource {
  return mergedAppFocusSource(tauriWindowFocusSource(), visibilityAppFocusSource());
}
