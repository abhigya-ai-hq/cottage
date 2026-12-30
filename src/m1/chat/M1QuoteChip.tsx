import { X } from "lucide-react";
import { quotePreview, type M1Quote } from "./quote";
import { M1IconButton } from "../ui/M1IconButton";

/**
 * The quote waiting above the composer's field: an annotation, not a card.
 *
 * A 2px rule on the left marks the passage, then one line names whose words
 * these are — `You` or `Cottage` — with the control that drops the quote at the
 * far right of that line, then the preview clamped to two lines. Nothing is
 * boxed: the composer's sheet is the only outline here, and the rule groups the
 * annotation without adding a second surface inside it.
 *
 * The full text stays in the draft that will be serialized; this only says
 * what is being answered and who said it.
 */
export function M1QuoteChip({
  quote,
  onRemove
}: {
  readonly quote: M1Quote;
  readonly onRemove: () => void;
}) {
  return (
    <div
      data-testid="m1-quote-chip"
      data-quote-role={quote.role}
      className="m1-enter flex min-w-0 items-stretch gap-3"
    >
      <span aria-hidden="true" className="w-0.5 shrink-0 rounded-full bg-m1-line-strong" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex h-7 min-w-0 items-center gap-2">
          <span className="m1-sr-only">
            {quote.role === "user" ? "Quoted from your message" : "Quoted from Cottage's reply"}
          </span>
          <span aria-hidden="true" className="truncate text-m1-xs font-semibold text-m1-ink-2">
            {quote.role === "user" ? "You" : "Cottage"}
          </span>
          <M1IconButton aria-label="Remove quote" onClick={onRemove} className="ml-auto h-7 w-7">
            <X aria-hidden="true" />
          </M1IconButton>
        </div>
        <span className="line-clamp-2 min-w-0 break-words text-m1-xs text-m1-ink-2">
          {quotePreview(quote.text)}
        </span>
      </div>
    </div>
  );
}
