/**
 * Destructive workspace reset confirmation used by the join screen.
 *
 * The old workspace is invalidated before any new one is created. The dialog
 * stays mounted while the request runs, locks every dismissal path, and keeps
 * a failure inline so the user can retry or cancel without losing context.
 */

import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import { M1Button } from "./ui/M1Button";

function focusables(container: HTMLElement | null): HTMLElement[] {
  if (container === null) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  );
}

export function WorkspaceResetDialog({
  busy,
  error,
  onCancel,
  onConfirm
}: {
  readonly busy: boolean;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    event.stopPropagation();
    const items = focusables(panelRef.current);
    if (items.length === 0) {
      event.preventDefault();
      panelRef.current?.focus();
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const index = active === null ? -1 : items.indexOf(active);
    const next = event.shiftKey
      ? index <= 0
        ? items[items.length - 1]
        : items[index - 1]
      : index === -1 || index === items.length - 1
        ? items[0]
        : items[index + 1];
    event.preventDefault();
    next?.focus();
  }

  return (
    <div
      data-m1-app
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      data-testid="m1-workspace-reset-dialog"
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[hsl(24_10%_10%/0.55)] p-4 text-m1-ink"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="flex w-full max-w-[440px] flex-col gap-4 rounded-m1-2xl border border-m1-line bg-m1-surface p-6 shadow-m1-dialog dark:shadow-none focus:outline-none"
      >
        <div className="flex flex-col gap-1.5">
          <h2
            id={titleId}
            className="font-sans text-m1-title font-semibold tracking-[-0.015em] text-m1-ink"
          >
            Delete threads and reset?
          </h2>
          <p id={descriptionId} className="text-pretty text-m1-sm leading-5 text-m1-ink-2">
            Threads are deleted from Cottage. Other devices stop syncing and can still read the
            threads saved on them. This can&apos;t be undone.
          </p>
        </div>
        {error === null ? null : (
          <p role="alert" className="text-m1-sm leading-[1.1875rem] text-m1-danger">
            {error}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <M1Button
            ref={cancelRef}
            type="button"
            variant="secondary"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </M1Button>
          <M1Button type="button" variant="danger" onClick={onConfirm} disabled={busy}>
            {busy ? "Resetting…" : "Delete and reset"}
          </M1Button>
        </div>
      </div>
    </div>
  );
}
