import { useEffect, useRef } from "react";

/**
 * Whether the keyboard in front of the reader carries a Command key. This reads
 * the browser's platform string rather than the platform singleton on purpose:
 * the singleton reports `isMacOS: false` for every web build, so a shell that
 * binds on it would ask for Ctrl+K under a ⌘K keycap. The keycap label and the
 * binding share this one check so they cannot drift apart again.
 *
 * `platform` is a parameter so the rule can be tested without a browser.
 */
export function isApplePlatform(
  platform: string | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator.platform ?? "")
): boolean {
  return platform !== undefined && /mac|iphone|ipad|ipod/i.test(platform);
}

/** The visible keycap for the one command shortcut. */
export function commandShortcutLabel(): string {
  return isApplePlatform() ? "⌘K" : "Ctrl K";
}

export interface ShortcutEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
}

/**
 * The one command shortcut: Meta+K on Apple keyboards, Ctrl+K everywhere else.
 * Modifier combinations, held keys, IME composition, and events another handler
 * already consumed never match. The matcher is pure so it can be tested without
 * a DOM.
 */
export function matchesCommandShortcut(event: ShortcutEventLike, isMac: boolean): boolean {
  if (event.altKey || event.shiftKey) return false;
  if (event.repeat || event.isComposing || event.defaultPrevented) return false;
  if (event.key.toLowerCase() !== "k") return false;

  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * Binds the command shortcut to `document` when one exists. The callback lives
 * in a ref so a changing handler does not tear down and re-add the listener
 * while the app is open. `enabled` is false while another modal owns Escape and
 * the keyboard. `isApple` defaults to the same rule as the keycap label; tests
 * pass it explicitly so the binding is not tied to the machine running them.
 */
export function useM1CommandShortcut(
  onOpen: () => void,
  enabled = true,
  isApple = isApplePlatform()
): void {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchesCommandShortcut(event, isApple)) return;
      event.preventDefault();
      onOpenRef.current();
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled, isApple]);
}
