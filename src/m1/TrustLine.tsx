import { ChevronDown } from "lucide-react";
import { cn } from "@/utils/utils";
import type { TrustSurface, TrustTone } from "./trustStatus";
import { M1Seal, type M1SealState } from "./ui/M1Seal";

const SEAL_STATE: Record<TrustTone, M1SealState> = {
  ok: "verified",
  warn: "neutral",
  bad: "failed",
  idle: "checking"
};

/**
 * The whole trust control: the seal, the status when it asks the reader to act,
 * and the disclosure. It opens the note inside the composer rather than an
 * overlay, so nothing covers the chat and focus never leaves the field.
 */
export function TrustLine({
  surface,
  open,
  onToggle,
  className
}: {
  surface: TrustSurface;
  open: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-testid="m1-trust"
      data-tone={surface.tone}
      aria-expanded={open}
      // The note is only in the document while it is open. A closed control
      // that points at an absent node is worse than no relationship at all.
      aria-controls={open ? "m1-trust-note" : undefined}
      aria-label={`${surface.label}. ${open ? "Hide details." : "Show details."}`}
      onClick={onToggle}
      className={cn(
        "relative inline-flex min-h-11 min-w-11 shrink-0 items-center justify-start gap-1.5 rounded-m1-sm text-m1-sm font-medium leading-4 transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface",
        surface.tone === "bad"
          ? "text-m1-danger hover:text-m1-danger"
          : surface.tone === "warn"
            ? "text-m1-warning hover:text-m1-ink"
            : "text-m1-ink-3 hover:text-m1-ink",
        className
      )}
    >
      <M1Seal state={SEAL_STATE[surface.tone]} size={16} />
      {/*
        A state that needs no action is the seal alone. A blocked state names
        itself, because it asks the reader to act. The accessible name states
        the fact in full at every width.
      */}
      {surface.blocked ? (
        <>
          <span>{surface.label}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "h-3 w-3 shrink-0 text-m1-ink-3 transition-transform duration-120 ease-m1-out",
              open && "rotate-180"
            )}
          />
        </>
      ) : null}
    </button>
  );
}
