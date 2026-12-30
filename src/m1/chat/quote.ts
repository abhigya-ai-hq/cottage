/**
 * A message the reader pulled into the composer to answer with it quoted.
 *
 * A quote is a draft, not a message: it lives beside the typed text until the
 * hand-off serializes both into one string, and it is dropped with the draft.
 * `role` says whose words these are, so the chip can name the source without
 * the transcript having to be consulted again.
 */
export interface M1Quote {
  readonly text: string;
  readonly role: "user" | "assistant";
}

/** A line that opens or closes a fenced code block, language tag included. */
const FENCE = /^\s*(?:```|~~~)/;

/** Markers that start a block line: headings, quotes, bullets and ordered items. */
const BLOCK_MARKER = /^\s*(?:#{1,6}\s+|>\s?|\d{1,9}[.)]\s+|[-*+]\s+)/;

/** Drop the block markers a line may stack, such as `> - item`, until none are left. */
function stripBlockMarkers(line: string): string {
  let rest = line;
  for (;;) {
    const next = rest.replace(BLOCK_MARKER, "");
    if (next === rest) return rest;
    rest = next;
  }
}

/**
 * Drop the inline markers that pair up: emphasis, strong and strikethrough, plus
 * backticks. A marker only pairs around content that starts and ends on a
 * non-space character, `__` needs a multi-word span so `__init__` survives, and
 * an underscore only pairs at a word edge, so `snake_case` survives.
 */
function stripInline(line: string): string {
  return line
    .replace(/`+/g, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|[^\w])__([^_]*\s[^_]*)__(?!\w)/g, "$1$2")
    .replace(/(^|[^\w])~~([^\s~](?:[^~]*[^\s~])?)~~(?!\w)/g, "$1$2")
    .replace(/(^|[^\w*])\*([^\s*](?:[^*]*[^\s*])?)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_([^\s_](?:[^_]*[^\s_])?)_(?!\w)/g, "$1$2");
}

/**
 * One line of a quote: block and inline markers removed, whitespace collapsed,
 * then cut at the last word that fits, with an ellipsis. The stored text keeps
 * every character; this is only what the chip paints, so a paragraph or a code
 * block still fits in the two lines the chip allows.
 *
 * The result, ellipsis included, is never longer than `max`. Empty or
 * whitespace-only input paints nothing.
 */
export function quotePreview(text: string, max = 140): string {
  const limit = Math.max(1, Math.floor(max));
  const flat = text
    .split("\n")
    .map((line) => (FENCE.test(line) ? "" : stripBlockMarkers(line)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const plain = stripInline(flat).replace(/\s+/g, " ").trim();
  if (plain.length <= limit) return plain;

  const room = plain.slice(0, limit - 1);
  const lastSpace = room.lastIndexOf(" ");
  const cut = lastSpace > 0 ? room.slice(0, lastSpace) : room;
  return `${cut.trimEnd()}…`;
}

/**
 * The message a quoted hand-off sends: every line of the quote behind `> `,
 * a blank line, then the body.
 *
 * An empty quote (or none at all) returns the body alone, so the caller can
 * pass its draft state without a branch. A quote with no body returns just the
 * block, without a trailing blank line that Markdown would read as an empty
 * paragraph.
 */
export function serializeQuote(quote: M1Quote | null, body: string): string {
  if (quote === null) return body;
  const text = quote.text.replace(/\r\n?/g, "\n").trimEnd();
  if (text.trim() === "") return body;

  const block = text
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  return body === "" ? block : `${block}\n\n${body}`;
}
