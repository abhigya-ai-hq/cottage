import type { KeyboardEvent } from "react";

/** Every focusable row inside an open menu, in DOM order. */
export const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"]';

/**
 * Arrow, Home and End move focus inside an open menu. Escape and Tab are left
 * to the caller, which owns where focus goes when the menu closes.
 */
export function moveMenuFocus(event: KeyboardEvent<HTMLElement>): void {
  if (
    event.key !== "ArrowDown" &&
    event.key !== "ArrowUp" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return;
  }

  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)];
  if (items.length === 0) return;
  event.preventDefault();
  const current =
    typeof document === "undefined" ? -1 : items.indexOf(document.activeElement as HTMLElement);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : event.key === "ArrowDown"
          ? (current + 1 + items.length) % items.length
          : (current - 1 + items.length) % items.length;
  items[next]?.focus();
}
