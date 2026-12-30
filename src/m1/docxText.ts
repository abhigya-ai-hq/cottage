/**
 * DOCX text for the browser build.
 *
 * A `.docx` is a zip: the words are in `word/document.xml`, inside `w:t`
 * elements, and the paragraph marks are `</w:p>`. This module opens that one
 * entry and reads the run text, which is the same thing the table in
 * `docs/m1.md` promises for every realm — the document's text, not the file.
 *
 * **Why not a converter.** A library that renders DOCX to HTML would parse
 * styles, tables and numbering this client has no way to show: the composer
 * sends plain text inside a fixed marker. Reading the runs is smaller, has one
 * dependency (`fflate`, for the zip), and produces exactly what the model
 * receives. Tables and footnotes come through as their text, in reading order.
 *
 * **Tracked deletions are not read.** `w:delText` holds text the author
 * removed, so it is skipped by construction: only `w:t` is collected.
 *
 * **The zip is untrusted.** A 10 MB archive can expand to far more than 10 MB
 * of XML, so the one entry this module needs is the only entry it inflates, and
 * an entry larger than {@link DOCX_XML_MAX_BYTES} is refused before inflating.
 */

import { strFromU8, unzipSync } from "fflate";

/** The one entry a `.docx` keeps its body in. */
const DOCUMENT_ENTRY = "word/document.xml";

/**
 * The largest `word/document.xml` this client will inflate. A 10 MB file
 * usually carries well under a megabyte of body XML; 32 MB is far past any
 * document a chat can use and far short of a zip bomb's useful size.
 */
export const DOCX_XML_MAX_BYTES = 32 * 1024 * 1024;

/** The document body's XML, or an error naming what was wrong. */
export function readDocumentXml(bytes: Uint8Array): string {
  let entry: Uint8Array | undefined;
  try {
    const entries = unzipSync(bytes, {
      filter: (file) => file.name === DOCUMENT_ENTRY && file.originalSize <= DOCX_XML_MAX_BYTES
    });
    entry = entries[DOCUMENT_ENTRY];
  } catch {
    // A zipped file that is not a zip, a truncated archive, an unsupported
    // compression method: all of them are "this is not a Word document".
    throw new Error("not-a-document");
  }
  if (entry === undefined) throw new Error("not-a-document");
  return strFromU8(entry);
}

/** One XML character reference or named entity, decoded as text. */
const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'"
};

/** Decodes the five XML entities and numeric references a Word run may hold. */
export function decodeXmlText(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/**
 * The body's text.
 *
 * `mc:Fallback` is dropped first: Word writes both a modern and a legacy branch
 * around shapes, and each branch can repeat the same words. `w:tab` and
 * `w:br` become the characters they render as; `</w:p>` ends a line, which is
 * what a paragraph is in plain text.
 */
export function docxXmlToText(xml: string): string {
  const body = xml.replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, "");

  const tokens =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>|<\/w:p>/g;
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(body)) !== null) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlText(match[1]));
    } else if (match[0].startsWith("</w:p")) {
      parts.push("\n");
    } else if (match[0].startsWith("<w:tab")) {
      parts.push("\t");
    } else {
      parts.push("\n");
    }
  }
  return parts.join("");
}

/**
 * Reads a `.docx` body to text. Throws `not-a-document` when the bytes are not
 * a Word file this client can read, which the caller turns into a refusal.
 */
export function extractDocxText(bytes: ArrayBuffer | Uint8Array): string {
  return docxXmlToText(
    readDocumentXml(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
  );
}
