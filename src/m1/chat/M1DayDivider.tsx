/**
 * A date folio between transcript days. It is a separator with an accessible
 * name, never a heading or a tab stop. An empty label (an invalid timestamp
 * group) renders nothing so the message stays in the transcript without a
 * false divider.
 *
 * The folio owns its space on both sides with 32px of padding — the same value
 * as the gap between two exchanges, because a day boundary is a larger break,
 * not a smaller one. Padding rather than a margin means the gap cannot collapse
 * with the turn below it, and the folio sits outside the column that stacks
 * turns, so the stack's own 32px gap never doubles it: the 80px block is the
 * whole boundary, whether the day opens with a prompt or with a reply.
 *
 * The label is a micro stamp, not a heading: uppercase at the 11px step, ink-3,
 * between two hairlines that span the column.
 */
export function M1DayDivider({ label }: { label: string }) {
  if (label.trim() === "") return null;

  return (
    <div
      role="separator"
      aria-label={`Messages from ${label}`}
      data-testid="m1-day-divider"
      className="flex w-full items-center gap-3 py-8"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-m1-line" />
      <span className="m1-tabular text-m1-2xs font-medium uppercase leading-4 text-m1-ink-3">
        {label}
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-m1-line" />
    </div>
  );
}
