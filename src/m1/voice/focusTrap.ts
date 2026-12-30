/**
 * The keyboard contract of a full-screen dialog.
 *
 * The phone's voice mode covers the app shell but is mounted *inside* it, so the
 * shell cannot be marked inert from here without taking the dialog with it. A
 * focus trap is what keeps the covered chrome — the sidebar trigger, the header,
 * the links behind the canvas — out of the tab order, and what puts the reader
 * on the mode instead of on `BODY` when it opens.
 */

/** Whether the node or any ancestor carries `inert`. */
function hasInertAncestor(node: HTMLElement): boolean {
  let current: HTMLElement | null | undefined = node;
  while (current != null) {
    if (current.hasAttribute("inert")) return true;
    current = current.parentElement;
  }
  return false;
}

/** The controls inside `root` that can take focus, in tab order. */
export function focusableWithin(root: ParentNode): HTMLElement[] {
  const nodes = root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  return [...nodes].filter(
    (node) => !hasInertAncestor(node) && node.getAttribute("aria-hidden") !== "true"
  );
}

/**
 * Keeps Tab inside a dialog.
 *
 * With no focusable child the dialog itself holds focus. With focus outside the
 * dialog the first Tab is pulled back to the edge it came from, so a covered
 * control can never be reached by tabbing forward from the mode.
 */
export function trapTab(
  event: {
    readonly key: string;
    readonly shiftKey: boolean;
    preventDefault(): void;
  },
  items: readonly HTMLElement[],
  active: Element | null,
  fallback: HTMLElement | null
): void {
  if (event.key !== "Tab") return;

  const first = items[0];
  const last = items[items.length - 1];
  if (first === undefined || last === undefined) {
    event.preventDefault();
    fallback?.focus();
    return;
  }

  const inside = active !== null && items.some((item) => item === active);
  if (!inside) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  }
}
