/**
 * Bringing branch surfaces into view.
 *
 * Both helpers run one frame after the state change that creates or repaints
 * the target, so the DOM the reader will actually see is the one measured. They
 * are separate from `M1Chat` because focus is the contract here, and a
 * component test cannot prove a document focus call without a DOM.
 */

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Brings a switched version into view after the sheet has closed. The row is
 * found by its branch point, not by message id: the turn it controls was
 * repainted in place, and its message id changed with the choice.
 *
 * Returns whether the row was there to reveal. A missing row is not a dead end:
 * focus goes to the transcript region so the next Tab continues inside the
 * chat instead of starting over from the top of the page.
 */
export function revealBranchPoint(parentKey: string): boolean {
  if (typeof document === "undefined" || typeof requestAnimationFrame !== "function") return false;
  const selector = `[data-branch-parent-key="${parentKey.replace(/["\\]/g, "\\$&")}"]`;
  const row = document.querySelector<HTMLElement>(selector);
  requestAnimationFrame(() => {
    if (row === null || !row.isConnected) {
      document.querySelector<HTMLElement>('[data-testid="m1-message-log"]')?.focus();
      return;
    }
    row.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    // `focus()` scrolls the row into view with `auto` behaviour, which would
    // cancel the smooth scroll started on the line above.
    row.focus({ preventScroll: true });
  });
  return row !== null;
}

/**
 * Brings the refusal note under the transcript into view. A branch refused by a
 * cap or a store failure is decided at the pressed turn, which can be far above
 * the note; without this the sentence exists but the reader never sees it.
 */
export function revealBranchNotice(): void {
  if (typeof document === "undefined" || typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    const notice = document.querySelector<HTMLElement>('[data-testid="m1-turn-error"]');
    if (notice === null) return;
    notice.scrollIntoView?.({
      block: "nearest",
      behavior: prefersReducedMotion() ? "auto" : "smooth"
    });
  });
}
