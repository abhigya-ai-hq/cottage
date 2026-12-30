/**
 * Attachments: a document is read to text on the device, and that text travels
 * with the message.
 *
 * **Documents are extracted, never carried.** A document is handed to a
 * platform extractor the moment it is staged, and what the shelf keeps is the
 * text that came back. The bytes are transient: they are not in the draft, not
 * in a message row, and not in a sync frame. That is the whole reason a 10 MB
 * PDF can be attached at all — the row would never hold it. See
 * {@link extractDocumentText} for the path on each platform.
 *
 * **The text is sent.** This build's request body carries each message as
 * `{ role, content: string }`, so {@link composeMessageText} appends the staged
 * document's text to the typed message behind a fixed marker and the name of
 * the file. The request stays text only: the original bytes never leave the
 * device, and no content-part shape exists in `inference.ts` or in the proxy
 * contract.
 *
 * **Photos are synced attachments.** Photo staging, normalization and request
 * content parts live in `photos.ts`, `photoStore.ts` and `session.ts`. A sent
 * message stores each normalized photo as its own additive `messageAttachment`
 * table row (one photo per row, ordered by `position`), so a photo fits
 * Evolu's mutation budget independently of the message text and linked
 * devices render and use it in later context. The message row's older
 * nullable `attachments` JSON column is still read for legacy rows;
 * `photoStore.ts` is the fallback for rows written before photo sync.
 *
 * The document limits bound the *text*, because that is what survives. The
 * per-file cap matches the extractor's own cap in `src-tauri/src/pdf_extractor.rs`
 * (`MAX_DOCUMENT_BYTES`), so a file the client accepts is never one the native
 * side then refuses. The text caps are stated in messages and enforced here.
 */

import { isNativeWebview } from "./nativeUrls";

/**
 * The image formats a stored attachment can name.
 *
 * Staging normalizes photos to these types before each is written to its own
 * synced `messageAttachment` row, and the row parser accepts them on read.
 */
export const M1_ATTACHMENT_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type M1AttachmentMimeType = (typeof M1_ATTACHMENT_MIME_TYPES)[number];

/**
 * The document formats the client can read to text.
 *
 * `text/plain` is the row type for every plain-text format: a `.ts`, a `.csv`
 * variant, a `.log` and a `.yml` are all text, and the row needs one stable
 * value rather than a member per extension. CSV and JSON keep their own row
 * types because the chip names them.
 */
export const M1_DOCUMENT_MIME_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json"
] as const;
export type M1DocumentMimeType = (typeof M1_DOCUMENT_MIME_TYPES)[number];

const KIB = 1024;
const MIB = 1024 * 1024;

/** Per stored image. Part of the row shape, not a staging limit. */
export const M1_ATTACHMENT_MAX_BYTES = 4 * MIB;
/** Per stored message. */
export const M1_ATTACHMENT_MAX_COUNT = 4;
/**
 * Per stored message, summed. Legacy rows stored the list in
 * `message.attachments`; new rows store one photo per table row.
 */
export const M1_ATTACHMENT_MAX_TOTAL_BYTES = 6 * MIB;
/**
 * Per photo in a synced `messageAttachment` row. One photo's base64 and row
 * metadata must fit Evolu's 640,000-byte mutation budget; 384 KiB raw encodes
 * to 524,288 base64 characters, leaving over 100 KiB for the row fields.
 */
export const M1_SYNCED_ATTACHMENT_MAX_BYTES = 384 * KIB;
/** The description doubles as the image's alt text. */
export const M1_ATTACHMENT_DESCRIPTION_MAX = 200;
/** A file name is stored and announced; it is not a path. */
export const M1_ATTACHMENT_NAME_MAX = 200;
/** Ids are generated tokens; the cap only rejects a value nobody could mean. */
const ID_MAX = 200;

/**
 * Per document. Matches `MAX_DOCUMENT_BYTES` in `src-tauri/src/pdf_extractor.rs`;
 * a lower client cap would refuse files the device can read, and a higher one
 * would turn every large file into a round trip that ends in a refusal.
 */
export const M1_DOCUMENT_MAX_BYTES = 10 * MIB;
/** Per message. */
export const M1_DOCUMENT_MAX_COUNT = 4;
/**
 * Retained characters per document, in UTF-16 units — the unit the prompt
 * estimator in `inference.ts` charges in. The worst case it has to survive is
 * one token per code point, and the 8,192-token reply budget leaves 118,784
 * tokens of input, so 100,000 characters fits any script with room for the
 * typed message and the system instruction.
 */
export const M1_DOCUMENT_MAX_TEXT_CHARS = 100_000;
/**
 * Per message, summed, in the same UTF-16 units. This is the input budget, not
 * a second row limit: the worst case charges one token per code point, so a
 * turn written in a dense script can carry at most 118,784 characters of text
 * at the reply budget. Two full documents would be 200,000 characters
 * — 200,000 tokens against that budget — so the sum is one document's worth:
 * one file, or several small ones inside the count of four. That leaves 18,784
 * tokens for the typed prompt and the system instruction.
 *
 * The typed prompt itself is the user's own text and is not capped here. It is
 * the final user turn, which the send half always keeps even when it alone
 * overflows, so this cap bounds the shelf, not the message.
 */
export const M1_DOCUMENT_MAX_TOTAL_TEXT_CHARS = M1_DOCUMENT_MAX_TEXT_CHARS;

/**
 * The extensions a plain-text file is recognised by when it declares no type.
 *
 * A browser maps `text/plain` to a handful of these and nothing at all to most
 * code formats, so the extension is what identifies a `.ts` or a `.yml` picked
 * from a folder. CSV, JSON and Markdown keep their own row types; everything
 * else here is `text/plain`.
 */
const TEXT_EXTENSIONS = [
  "txt",
  "md",
  "markdown",
  "csv",
  "json",
  "jsonl",
  "ndjson",
  "log",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "pyi",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "php",
  "sql",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "vue",
  "svelte",
  "astro",
  "graphql",
  "gql",
  "proto",
  "gradle",
  "r",
  "lua",
  "pl",
  "pm",
  "dart",
  "ex",
  "exs",
  "erl",
  "hs",
  "scala",
  "clj",
  "cljs",
  "tex",
  "diff",
  "patch"
] as const;

/**
 * The `accept` attribute of the file picker.
 *
 * A MIME list alone would hide the code and plain-text formats that many
 * systems map to no type at all, so the extensions the parser reads are named
 * too. The picker offers documents, and nothing else.
 */
const DOCUMENT_ACCEPT_EXTENSIONS = ["pdf", "docx", ...TEXT_EXTENSIONS]
  .map((extension) => `.${extension}`)
  .join(",");
export const M1_DOCUMENT_ACCEPT = `${M1_DOCUMENT_MIME_TYPES.join(",")},${DOCUMENT_ACCEPT_EXTENSIONS}`;

/** The document formats in prose. `MD` is the tile label; prose says Markdown. */
export const M1_DOCUMENT_FORMATS = "PDF, DOCX, text, CSV or JSON";

/**
 * The one refusal for a file that is not a supported document. The picker takes
 * documents only, so a GIF is refused with the document formats rather than an
 * image line the shelf can no longer honour.
 */
export const M1_UNSUPPORTED_FILE_MESSAGE = `That file isn't one Cottage can read. Use a ${M1_DOCUMENT_FORMATS} document.`;

/** A PDF the parser needs a password to open. */
export const M1_DOCUMENT_PASSWORD_MESSAGE =
  "That document is password-protected, so Cottage can't read it yet.";

/** A document the extractor produced no text from. */
export const M1_DOCUMENT_EMPTY_MESSAGE = "That document has no text Cottage can read.";

/**
 * A text file whose bytes are not UTF-8. Both paths make the same refusal with
 * the same words: the web path decodes in the page and the native path decodes
 * in Rust, and neither should sound like the other failed differently.
 */
export const M1_TEXT_ENCODING_MESSAGE = "That text file isn't UTF-8, so Cottage can't read it.";

/** The fallback for an extraction failure whose reason is not ours to publish. */
export const M1_DOCUMENT_FAILURE_MESSAGE =
  "Cottage couldn't read that document. Try a different one.";

const DOCUMENT_LABELS: Record<M1DocumentMimeType, string> = {
  "application/pdf": "PDF",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
  "text/plain": "TXT",
  "text/markdown": "MD",
  "text/csv": "CSV",
  "application/json": "JSON"
};

/**
 * A declared type that names the same format under another name. Only aliases
 * that are unambiguous are folded: a document that declares something else is
 * refused rather than guessed at by its extension.
 */
const DOCUMENT_TYPE_ALIASES: Record<string, M1DocumentMimeType> = {
  "application/x-pdf": "application/pdf",
  "text/x-markdown": "text/markdown",
  "text/md": "text/markdown",
  "application/csv": "text/csv",
  "text/x-csv": "text/csv",
  "text/json": "application/json",
  "application/x-json": "application/json"
};

/**
 * Declared types that mean "this is text", beyond the row types above. A code
 * file, a config file and an HTML page are all text: what matters is that the
 * bytes decode as UTF-8, not which office suite wrote them. They fold onto
 * `text/plain`, the row type that carries plain text.
 */
const TEXTUAL_TYPES = [
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/sql",
  "application/graphql",
  "application/x-sh",
  "application/x-httpd-php"
] as const;

/** The type a plain-text extension resolves to, by name. */
const TEXT_EXTENSION_TYPES: Record<string, M1DocumentMimeType> = {
  csv: "text/csv",
  json: "application/json",
  jsonl: "application/json",
  ndjson: "application/json",
  md: "text/markdown",
  markdown: "text/markdown"
};

/** The type a file with no declared type resolves to, by extension. */
const DOCUMENT_EXTENSIONS: Record<string, M1DocumentMimeType> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ...Object.fromEntries(TEXT_EXTENSIONS.map((extension) => [extension, "text/plain"])),
  ...TEXT_EXTENSION_TYPES
};

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The byte length a base64 body decodes to, or null when it is not base64. */
function base64ByteLength(data: string): number | null {
  if (data === "" || data.length % 4 !== 0 || !BASE64.test(data)) return null;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

/**
 * A media type without its parameters. `text/plain;charset=utf-8` is a plain
 * text file; the parameter describes the bytes, not the format, and a renderer
 * or a platform picker may append one.
 */
function withoutParameters(type: string): string {
  const value = type.trim().toLowerCase();
  const semicolon = value.indexOf(";");
  return (semicolon === -1 ? value : value.slice(0, semicolon)).trim();
}

/**
 * `image/jpg` is what some file managers and clipboard payloads report for a
 * JPEG. It is the same format, so it is normalised rather than refused. Only
 * the stored-row parser uses this now: staging takes documents only.
 */
export function normaliseAttachmentType(type: string): string {
  const value = withoutParameters(type);
  return value === "image/jpg" ? "image/jpeg" : value;
}

/** Whether a stored attachment names a format the row contract knows. */
export function isAttachmentType(type: string): type is M1AttachmentMimeType {
  return (M1_ATTACHMENT_MIME_TYPES as readonly string[]).includes(normaliseAttachmentType(type));
}

/**
 * A document type spelled the same format another way, or folded onto the row
 * type that carries it.
 *
 * Aliases win first, then the row types. Everything after that which declares
 * itself as text — any `text/*`, or a textual application type such as JSON or
 * XML under its older name — folds onto `text/plain`. A type this client does
 * not read is returned unchanged so the caller can refuse it by name.
 */
export function normaliseDocumentType(type: string): string {
  const value = withoutParameters(type);
  const aliased = DOCUMENT_TYPE_ALIASES[value];
  if (aliased !== undefined) return aliased;
  if ((M1_DOCUMENT_MIME_TYPES as readonly string[]).includes(value)) return value;
  if (value.startsWith("text/") || (TEXTUAL_TYPES as readonly string[]).includes(value)) {
    return "text/plain";
  }
  return value;
}

export function isDocumentType(type: string): type is M1DocumentMimeType {
  return (M1_DOCUMENT_MIME_TYPES as readonly string[]).includes(normaliseDocumentType(type));
}

/** Whether a document is plain text, which a browser can read with no parser. */
export function isTextDocumentType(type: string): boolean {
  const normalised = normaliseDocumentType(type);
  return (
    normalised === "text/plain" ||
    normalised === "text/markdown" ||
    normalised === "text/csv" ||
    normalised === "application/json"
  );
}

/** The extension a name ends with, or `""`. A dotfile is not an extension. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name
    .slice(dot + 1)
    .trim()
    .toLowerCase();
}

/**
 * The document format a file is, or null when it is not one this client reads.
 *
 * A declared type is answered by that type alone: a file that says it is an
 * image is not made a document by its name. The extension is read only when the
 * declaration carries no format — a `.md` picked on a system that maps no MIME
 * type to it, or a file reported as `application/octet-stream`, which is what a
 * folder full of code files reports.
 */
export function documentTypeForFile(file: M1AttachmentFile): M1DocumentMimeType | null {
  const declared = normaliseDocumentType(file.type);
  if (isDocumentType(declared)) return declared;
  if (declared !== "" && declared !== "application/octet-stream") return null;
  return DOCUMENT_EXTENSIONS[extensionOf(file.name)] ?? null;
}

/** The short document label: `PDF`, `DOCX`, `TXT`, `MD`, or a neutral `File`. */
export function documentTypeLabel(type: string): string {
  const normalised = normaliseDocumentType(type);
  return isDocumentType(normalised) ? DOCUMENT_LABELS[normalised] : "File";
}

/**
 * A size a reader can check against the limit. Binary units, because the limit
 * is binary: 4 MiB labels as `4 MB`, and 4,000,000 bytes labels as `3.8 MB`,
 * which is the honest answer to "is this under the cap".
 *
 * One decimal is coarse: `4 MiB + 1` also labels as `4 MB`. A caller that
 * refuses on a limit must not repeat that label as if it proved the failure,
 * which is what {@link readsAsLimit} and the refusals below guard against.
 */
export function attachmentSizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < MIB) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / MIB).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** A character count with thousands separators, in the Latin digits a count is read in. */
export function characterCountLabel(characters: number): string {
  if (!Number.isFinite(characters) || characters <= 0) return "0";
  return Math.round(characters).toLocaleString("en-US");
}

/**
 * Whether a value and the limit it broke share the rounded label. A file one
 * byte over 4 MiB reads `4 MB`, so "That document is 4 MB. The limit is 4 MB
 * per document." would contradict itself; the refusal says "over" instead.
 */
function readsAsLimit(bytes: number, limitBytes: number): boolean {
  return attachmentSizeLabel(bytes) === attachmentSizeLabel(limitBytes);
}

/** The document format and limit line. */
export const M1_DOCUMENT_LIMITS = `${M1_DOCUMENT_FORMATS} · up to ${M1_DOCUMENT_MAX_COUNT} documents · ${attachmentSizeLabel(M1_DOCUMENT_MAX_BYTES)} each · ${characterCountLabel(M1_DOCUMENT_MAX_TOTAL_TEXT_CHARS)} characters of text per message`;

/** What the shelf holds, in the count the announcement and the copy need. */
export interface M1DocumentCounts {
  readonly documents: number;
}

/**
 * The live-region line for the shelf: what is attached, and that it goes with
 * the message. The count is the only thing that changes; typing never does.
 * Files being read are the one other state, and they come before the count
 * because they are the answer to "why did nothing appear". More than one can be
 * in flight, because a second pick is allowed while the first is still decoding.
 */
export function attachmentAnnouncement(
  counts: M1DocumentCounts,
  reading: readonly string[] = []
): string {
  if (reading.length === 1) return `Reading ${reading[0]}`;
  if (reading.length > 1) return `Reading ${reading.length} files`;

  if (counts.documents === 0) return "";
  const noun = counts.documents === 1 ? "1 document" : `${counts.documents} documents`;
  return `${noun} attached, will be sent with your message`;
}

/** The least a file has to expose to be checked; a `File` satisfies it. */
export interface M1AttachmentFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export type M1AttachmentRejection = "type" | "size" | "count" | "total";

export type M1AttachmentCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: M1AttachmentRejection; readonly message: string };

/**
 * Checks one document against the format, size and count limits, before its
 * bytes are handed to an extractor. The text is checked after extraction, by
 * {@link checkDocumentTextTotal}, because its length is not known yet.
 */
export function checkDocument(
  file: M1AttachmentFile,
  staged: readonly M1DocumentDraft[]
): M1AttachmentCheck {
  if (documentTypeForFile(file) === null) {
    return { ok: false, reason: "type", message: M1_UNSUPPORTED_FILE_MESSAGE };
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, reason: "size", message: "That document is empty." };
  }

  if (file.size > M1_DOCUMENT_MAX_BYTES) {
    const limit = attachmentSizeLabel(M1_DOCUMENT_MAX_BYTES);
    return {
      ok: false,
      reason: "size",
      message: readsAsLimit(file.size, M1_DOCUMENT_MAX_BYTES)
        ? `That document is over ${limit}, the limit for one document.`
        : `That document is ${attachmentSizeLabel(file.size)}. The limit is ${limit} per document.`
    };
  }

  if (staged.length >= M1_DOCUMENT_MAX_COUNT) {
    return {
      ok: false,
      reason: "count",
      message: `A message can carry ${M1_DOCUMENT_MAX_COUNT} documents. Remove one first.`
    };
  }

  return { ok: true };
}

/**
 * Checks the extracted text of one document against the message's text budget.
 * The per-document cap is not a refusal: {@link capDocumentText} keeps the first
 * {@link M1_DOCUMENT_MAX_TEXT_CHARS} and the chip says how much was kept. This
 * is the summed cap, where a second full document would exceed what one turn
 * can carry.
 */
export function checkDocumentTextTotal(
  staged: readonly M1DocumentDraft[],
  characters: number
): M1AttachmentCheck {
  const total = staged.reduce((sum, item) => sum + item.characters, 0) + characters;
  if (total <= M1_DOCUMENT_MAX_TOTAL_TEXT_CHARS) return { ok: true };

  const limit = characterCountLabel(M1_DOCUMENT_MAX_TOTAL_TEXT_CHARS);
  const readsAsTotal = characterCountLabel(total) === limit;
  return {
    ok: false,
    reason: "total",
    message: readsAsTotal
      ? `Those documents would total over ${limit} characters of text, the limit for one message.`
      : `Those documents would total ${characterCountLabel(total)} characters of text. A message can carry ${limit} characters.`
  };
}

/**
 * One document staged in the composer, after extraction.
 *
 * There is no `file` field on purpose: the bytes are spent by the time this
 * exists, and the text below is what the message carries. A 10 MB PDF leaves
 * roughly 100,000 characters behind, not 10 MB of anything.
 */
export interface M1DocumentDraft {
  readonly kind: "document";
  readonly id: string;
  readonly name: string;
  readonly type: M1DocumentMimeType;
  /** The retained text: the whole extraction, or its first {@link M1_DOCUMENT_MAX_TEXT_CHARS}. */
  readonly text: string;
  /** `text`'s length in UTF-16 units. */
  readonly characters: number;
  /** What the extractor produced, before the per-document cap. */
  readonly extractedCharacters: number;
}

/**
 * A document's name, folded onto one line and trimmed to what a row and a label
 * can hold. A `CR` or `LF` in a file name would split a chip, a queue row, and
 * the marker line, so it becomes a space here, once, for every surface.
 */
export function attachmentDisplayName(name: string, fallback: string): string {
  const folded = name.replace(/[\r\n]+/g, " ").trim();
  return folded.slice(0, M1_ATTACHMENT_NAME_MAX) || fallback;
}

/** The text of one document, capped, with the count that explains the cap. */
export interface M1CappedDocumentText {
  readonly text: string;
  readonly characters: number;
  readonly extractedCharacters: number;
}

/**
 * Keeps at most {@link M1_DOCUMENT_MAX_TEXT_CHARS} UTF-16 units. A cap that
 * splits a surrogate pair would leave a lone half in the row, which renders as
 * a replacement glyph and encodes as invalid UTF-8 on the way to the model; the
 * last unit is dropped instead.
 */
export function capDocumentText(text: string): M1CappedDocumentText {
  const extractedCharacters = text.length;
  if (extractedCharacters <= M1_DOCUMENT_MAX_TEXT_CHARS) {
    return { text, characters: extractedCharacters, extractedCharacters };
  }

  let end = M1_DOCUMENT_MAX_TEXT_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  const kept = text.slice(0, end);
  return { text: kept, characters: kept.length, extractedCharacters };
}

/** Stages one document from the text an extractor returned. */
export function createDocumentDraft(
  file: M1AttachmentFile,
  capped: M1CappedDocumentText,
  id: string = crypto.randomUUID()
): M1DocumentDraft {
  const type = documentTypeForFile(file);
  if (type === null) {
    throw new Error("An unsupported document cannot be staged.");
  }

  return {
    kind: "document",
    id,
    name: attachmentDisplayName(file.name, "Document"),
    type,
    text: capped.text,
    characters: capped.characters,
    extractedCharacters: capped.extractedCharacters
  };
}

/* -------------------------------------------------------------------------- */
/* The outgoing message                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The line that opens one document's text in the message. It names the file so
 * the model, and a reader looking at the transcript, can tell where the typed
 * prompt stops and the document starts. Brackets are a mark that prose rarely
 * opens a line with, and the pair is two lines, not a fence that could be
 * mistaken for the document's own Markdown.
 *
 * A line break in the name would split the marker into two lines and let a file
 * name forge an `[End of document]`; the name is folded onto one line first,
 * `CR`/`LF` to a single space, the same way the chip shows it.
 */
export function documentOpenMarker(name: string): string {
  return `[Document: ${markerSafeName(name)}]`;
}

/** A name that cannot break, split, or forge the marker line. */
function markerSafeName(name: string): string {
  return name.replace(/[\r\n]+/g, " ").trim();
}

/** The line that closes one document's text. */
export const M1_DOCUMENT_CLOSE_MARKER = "[End of document]";

/**
 * A document's own lines that look like this client's markers. The extracted
 * text is untrusted: a PDF can contain `[Document: x]` or `[End of document]`,
 * and an unescaped line would let the body close the block early or open a
 * second one. The bracket is escaped on such a line, which keeps the text
 * readable in the transcript and stops it matching the marker while the model
 * still sees the document's words.
 */
function neutraliseMarkerLines(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      /^\s*\[(?=document:|end of document\])/i.test(line) ? line.replace(/^(\s*)\[/, "$1\\[") : line
    )
    .join("\n");
}

/** One document's block: the opening marker, its text, and the closing marker. */
export function documentMessageBlock(document: Pick<M1DocumentDraft, "name" | "text">): string {
  return `${documentOpenMarker(document.name)}\n${neutraliseMarkerLines(
    document.text
  )}\n${M1_DOCUMENT_CLOSE_MARKER}`;
}

/** The parts a composed message splits into, for the transcript's fold. */
export interface M1ComposedDocument {
  readonly name: string;
  readonly text: string;
}

export interface M1ComposedMessage {
  readonly prompt: string;
  readonly documents: readonly M1ComposedDocument[];
}

const OPEN_MARKER_LINE = /^\[Document: (.*)\]$/;

/**
 * Splits a stored message back into the typed prompt and its document blocks.
 *
 * This is what the transcript folds: the row keeps the whole composed text, and
 * the bubble shows the prompt plus one disclosure per block. A block is
 * recognised only when an opening line is followed, later, by an exact closing
 * line; anything else stays in the prompt, so ordinary prose that happens to
 * start with `[Document:` is not swallowed. A message with no well-formed
 * block returns its text as the prompt and no documents.
 */
export function splitComposedMessage(text: string): M1ComposedMessage {
  const lines = text.split("\n");
  const promptLines: string[] = [];
  const documents: M1ComposedDocument[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    const open = OPEN_MARKER_LINE.exec(line);
    if (open !== null) {
      let close = index + 1;
      while (close < lines.length && lines[close] !== M1_DOCUMENT_CLOSE_MARKER) close += 1;
      if (close < lines.length) {
        documents.push({
          name: open[1] ?? "",
          text: lines.slice(index + 1, close).join("\n")
        });
        index = close + 1;
        continue;
      }
    }
    if (documents.length === 0) promptLines.push(line);
    index += 1;
  }

  return { prompt: promptLines.join("\n").trim(), documents };
}

/**
 * The message this build sends for the typed text and the staged documents.
 *
 * The typed prompt comes first, because it is the instruction the documents
 * answer, then one block per document in the order they were staged. `""` for
 * no text and no documents, so a caller can test the hand-off with one string.
 * Nothing is trimmed from the document: {@link capDocumentText} already bounded
 * it, and the delimiters and the marker-line escaping are the only characters
 * this adds. A document is never a message on its own: the composer requires a
 * typed prompt, so `typed` is not empty on the live path.
 */
export function composeMessageText(typed: string, documents: readonly M1DocumentDraft[]): string {
  const parts = [typed.trim(), ...documents.map(documentMessageBlock)];
  return parts.filter((part) => part !== "").join("\n\n");
}

/* -------------------------------------------------------------------------- */
/* Extraction                                                                  */
/* -------------------------------------------------------------------------- */

/** Which extractor runs. `native` is the Tauri shell; `web` is a browser tab. */
export type M1ExtractionTarget = "native" | "web";

/** The file a document extractor is handed; a `File` satisfies it. */
export interface M1DocumentFile extends M1AttachmentFile {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type M1DocumentExtraction =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly message: string };

export interface M1DocumentExtractOptions {
  /** Test seam: force an extractor instead of detecting the runtime. */
  readonly target?: M1ExtractionTarget;
  /** Test seam: stand in for the Tauri `extract_document_content` command. */
  readonly invoke?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Test seam: stand in for reading the file's bytes. */
  readonly readBytes?: (file: M1DocumentFile) => Promise<ArrayBuffer>;
  /** Test seam: stand in for the browser's PDF parser. */
  readonly extractPdf?: (bytes: ArrayBuffer) => Promise<string>;
  /** Test seam: stand in for the browser's Word parser. */
  readonly extractDocx?: (bytes: ArrayBuffer) => string | Promise<string>;
}

/**
 * The runtime that will read a document, decided by the markers the Tauri shell
 * injects rather than by `src/utils/platform.ts`, which throws before
 * initialisation. A page with no markers is a browser tab.
 */
export function documentExtractionTarget(scope: unknown = globalThis): M1ExtractionTarget {
  return isNativeWebview(scope) ? "native" : "web";
}

/**
 * Fixed copy for a native extraction failure.
 *
 * The extractor returns authored sentences, but several of them append parser
 * detail after a colon. None of that reaches the DOM: a stable substring
 * selects one of these lines, and everything else — including an error shaped
 * like markup — reads as the fallback. The order matters: "too complex for
 * Cottage to OCR safely" contains `OCR` and must not be read as a missing
 * bundled OCR model.
 */
function documentFailureCopy(error: unknown): string {
  const raw = typeof error === "string" ? error : "";

  if (raw.includes("password-protected")) {
    return M1_DOCUMENT_PASSWORD_MESSAGE;
  }
  if (raw.includes("too complex")) {
    return "That document is too complex for Cottage to read safely. Try a smaller or simpler one.";
  }
  if (raw.includes("too large")) {
    return "That document's text is longer than Cottage can read in one go. Try a shorter document.";
  }
  if (raw.includes("OCR")) {
    return "That PDF is a scan, and Cottage's on-device OCR models aren't available in this build. Reinstall the app and try the PDF again.";
  }
  if (raw.includes("does not contain text")) {
    return M1_DOCUMENT_EMPTY_MESSAGE;
  }
  // `Failed to decode text file: …` is the Rust side's strict UTF-8 decoder,
  // which is the same refusal the web path makes in page.
  if (raw.includes("decode text file")) {
    return M1_TEXT_ENCODING_MESSAGE;
  }
  return M1_DOCUMENT_FAILURE_MESSAGE;
}

const BASE64_CHUNK = 0x8000;

/**
 * Base64 for one file, in chunks so a 10 MB buffer does not become 10 million
 * arguments to `String.fromCharCode`.
 */
function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + BASE64_CHUNK));
  }
  return btoa(binary);
}

/** The text field of the extractor's `{ document: { text_content } }` reply. */
function readExtractedText(reply: unknown): string | null {
  if (typeof reply !== "object" || reply === null) return null;
  const document = (reply as { document?: unknown }).document;
  if (typeof document !== "object" || document === null) return null;
  const text = (document as { text_content?: unknown }).text_content;
  return typeof text === "string" ? text : null;
}

/** Loaded only where the native path runs, so the web bundle never ships it. */
async function invokeNative(command: string, args: Record<string, unknown>): Promise<unknown> {
  const api = await import("@tauri-apps/api/core");
  return api.invoke(command, args);
}

/** Whether a parse failure is the document's password rather than its format. */
function isPasswordFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "PasswordException"
  );
}

/**
 * The browser's extractor.
 *
 * Text formats are decoded here with a strict UTF-8 decoder — the same
 * strictness the Rust side applies — so a file that is not UTF-8 is refused in
 * the same words on every realm. PDF and DOCX are parsed in the page by modules
 * loaded on demand: `pdfjs-dist` for the PDF text layer, and a zip reader for
 * the Word body. Neither module makes a request; the bytes never leave the tab.
 *
 * A scan has no text layer and a password cannot be opened. The first reads as
 * an empty document, the second as {@link M1_DOCUMENT_PASSWORD_MESSAGE}; every
 * other parser failure is the fallback line, never the parser's own words.
 */
async function readInBrowser(
  type: M1DocumentMimeType,
  bytes: ArrayBuffer,
  options: M1DocumentExtractOptions
): Promise<M1DocumentExtraction> {
  if (isTextDocumentType(type)) {
    try {
      return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      return { ok: false, message: M1_TEXT_ENCODING_MESSAGE };
    }
  }

  try {
    if (type === "application/pdf") {
      const extract = options.extractPdf ?? (await import("./pdfText")).extractPdfText;
      return { ok: true, text: await extract(bytes) };
    }
    if (type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
      const extract = options.extractDocx ?? (await import("./docxText")).extractDocxText;
      return { ok: true, text: await extract(bytes) };
    }
    // Every other type is text and was decoded above. A binary type added to
    // the picker without an adapter here is refused rather than handed to the
    // Word parser.
    return { ok: false, message: M1_DOCUMENT_FAILURE_MESSAGE };
  } catch (error) {
    return {
      ok: false,
      message: isPasswordFailure(error) ? M1_DOCUMENT_PASSWORD_MESSAGE : M1_DOCUMENT_FAILURE_MESSAGE
    };
  }
}

/**
 * Reads one document's text on this device.
 *
 * **Native (desktop, iOS, Android).** The bytes cross IPC to the Rust
 * `extract_document_content` command, which owns PDF parsing, Word parsing, and
 * PDF OCR. The file is never uploaded, and this command opens no network
 * request: the OCR models a scanned PDF needs ship inside the native bundle.
 * The command is registered in all three invoke handlers in
 * `src-tauri/src/lib.rs`.
 *
 * **Web.** Every format the picker offers is read in the page: text formats by
 * a strict UTF-8 decode, PDF by `pdfjs-dist`'s text layer, DOCX by
 * `src/m1/docxText.ts`. Both parsers are imported on demand, so the chat bundle
 * does not carry them. A scanned PDF has no text layer, so the web build has no
 * OCR and reports the document as having no readable text rather than
 * pretending. Nothing is uploaded on either path.
 *
 * The text is trimmed but not capped: `capDocumentText` owns the cap so the
 * caller can also report how much was dropped.
 */
export async function extractDocumentText(
  file: M1DocumentFile,
  options: M1DocumentExtractOptions = {}
): Promise<M1DocumentExtraction> {
  const type = documentTypeForFile(file);
  if (type === null) return { ok: false, message: M1_UNSUPPORTED_FILE_MESSAGE };

  // The extractor is also the read boundary: a caller that never ran
  // `checkDocument` still cannot hand a 40 MB file to the decoder.
  const admitted = checkDocument(file, []);
  if (!admitted.ok) return { ok: false, message: admitted.message };

  const target = options.target ?? documentExtractionTarget();
  const readBytes = options.readBytes ?? ((candidate: M1DocumentFile) => candidate.arrayBuffer());

  let bytes: ArrayBuffer;
  try {
    bytes = await readBytes(file);
  } catch {
    return { ok: false, message: M1_DOCUMENT_FAILURE_MESSAGE };
  }

  let text: string;
  if (target === "web") {
    const read = await readInBrowser(type, bytes, options);
    if (!read.ok) return read;
    text = read.text;
  } else {
    let reply: unknown;
    try {
      const invoke = options.invoke ?? invokeNative;
      reply = await invoke("extract_document_content", {
        fileBase64: base64FromBytes(new Uint8Array(bytes)),
        filename: file.name.trim().slice(0, M1_ATTACHMENT_NAME_MAX) || "document",
        fileType: type
      });
    } catch (error) {
      return { ok: false, message: documentFailureCopy(error) };
    }

    const extracted = readExtractedText(reply);
    if (extracted === null) return { ok: false, message: M1_DOCUMENT_FAILURE_MESSAGE };
    text = extracted;
  }

  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, message: M1_DOCUMENT_EMPTY_MESSAGE };
  return { ok: true, text: trimmed };
}

/* -------------------------------------------------------------------------- */
/* Stored images                                                               */
/* -------------------------------------------------------------------------- */

/**
 * One image stored on a message.
 *
 * `data` is base64 of the file's bytes, not a `data:` URL: the column is JSON,
 * so the type is already a field and a URL would repeat it in every row.
 *
 * A sent photo is stored as its own synced `messageAttachment` row, which is
 * additive and pinned by the Evolu schema. Rows from builds that predate
 * synced photos still parse without losing their text from the legacy
 * `message.attachments` column or device-local fallback.
 */
export interface MessageAttachment {
  readonly id: string;
  readonly type: M1AttachmentMimeType;
  readonly name: string;
  readonly size: number;
  /** Alt text carried by the row; current sends leave this empty. */
  readonly description: string;
  readonly data: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > max) return null;
  return trimmed;
}

function readAttachment(value: unknown): MessageAttachment | null {
  if (!isRecord(value)) return null;

  const id = readString(value.id, ID_MAX);
  const name = readString(value.name, M1_ATTACHMENT_NAME_MAX);
  if (id === null || name === null) return null;
  if (!isAttachmentType(typeof value.type === "string" ? value.type : "")) return null;

  const size = value.size;
  if (typeof size !== "number" || !Number.isInteger(size)) return null;
  if (size <= 0 || size > M1_ATTACHMENT_MAX_BYTES) return null;

  const description = typeof value.description === "string" ? value.description.trim() : "";
  if (description.length > M1_ATTACHMENT_DESCRIPTION_MAX) return null;

  const data = typeof value.data === "string" ? value.data : "";
  const bytes = base64ByteLength(data);
  // The stored size must describe the stored bytes, or the limit label and the
  // transcript's own arithmetic would disagree with the row.
  if (bytes === null || bytes !== size) return null;

  return {
    id,
    type: normaliseAttachmentType(value.type as string) as M1AttachmentMimeType,
    name,
    size,
    description,
    data
  };
}

/**
 * Reads the `attachments` column of a message row. The column is additive and
 * nullable, so an older row reads `null`, and a row written by a client this
 * build does not understand keeps its text: the whole value is parsed in a
 * `try`, and one malformed entry is dropped rather than invalidating the
 * message.
 */
export function parseMessageAttachments(
  raw: string | null | undefined
): readonly MessageAttachment[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const attachments: MessageAttachment[] = [];
  for (const entry of parsed.slice(0, M1_ATTACHMENT_MAX_COUNT)) {
    const attachment = readAttachment(entry);
    if (attachment !== null) attachments.push(attachment);
  }
  return attachments;
}

/**
 * Serialises attachments for the message row, validating what the column will
 * hold. This is the write boundary: a bad base64 body, an unknown format or an
 * oversized image is an error rather than a row the reader has to discard.
 */
export function serialiseMessageAttachments(attachments: readonly MessageAttachment[]): string {
  if (attachments.length > M1_ATTACHMENT_MAX_COUNT) {
    throw new Error(`A message cannot carry more than ${M1_ATTACHMENT_MAX_COUNT} images.`);
  }

  let total = 0;
  const values: MessageAttachment[] = [];
  for (const attachment of attachments) {
    const value = readAttachment(attachment);
    if (value === null) throw new Error("The image attachment is not valid.");
    total += value.size;
    values.push(value);
  }
  if (total > M1_ATTACHMENT_MAX_TOTAL_BYTES) {
    throw new Error("The message's images exceed the size limit.");
  }

  return JSON.stringify(values);
}
