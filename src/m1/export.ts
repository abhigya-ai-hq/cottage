/**
 * Plaintext exports for the settings surface.
 *
 * Three rules shape this file.
 *
 * 1. **Every export is plain text.** Nothing here encrypts, and the caller has
 *    to say so before the download starts. This is the one place where a
 *    confidential transcript leaves the encrypted boundary.
 * 2. **Serialization is a whitelist, never a spread.** Only the fields named
 *    below can reach a file, so the Account Secret, the recovery key, the
 *    session token, the trust pin, device identifiers, and any field a record
 *    grows later cannot leak into an export.
 * 3. **Delivery belongs to the port.** This module builds the bytes and names
 *    the file; `FilePort` decides how the realm hands it to the user.
 *
 * What an export deliberately leaves out: `pinnedAt` (view state), message
 * `status` (always `complete` today), the sync status, the per-install
 * `deviceId`, the device credential record, the trust pin, the Account Secret,
 * the recovery key, and the session token.
 */

import { createContext } from "react";
import type { FilePayload } from "@/ports/file";
import type { ConversationRecord } from "./conversationStore";
import type { M1Instructions } from "./instructions";
import type { M1TextSize } from "./preferences";
import type { Message } from "./session";
import { branchPath } from "./chat/branches";

/** Bumped only when a field changes shape, never when one is added. */
export const EXPORT_SCHEMA_VERSION = 1;

export const CONVERSATIONS_EXPORT_KIND = "cottage.conversations.export";
export const ACCOUNT_EXPORT_KIND = "cottage.account.export";

/**
 * The same ceiling the native save command enforces. Past this a history is a
 * bulk data problem, not something to build in a renderer: the sheet refuses
 * with an explicit message instead of trying and janking or dying.
 */
export const EXPORT_MAX_BYTES = 32 * 1024 * 1024;

/** Long enough to stay readable, short enough for a window title. */
const SLUG_MAX = 60;

const MARKDOWN_MIME = "text/markdown;charset=utf-8";
const JSON_MIME = "application/json;charset=utf-8";

/**
 * One file, as chunks. A Blob takes the array directly, so a large archive is
 * never flattened into a second giant string; `exportText` joins only when a
 * caller genuinely needs one string (the native commands and tests).
 */
export type ExportFile = FilePayload;

export function exportText(file: ExportFile): string {
  return file.parts.join("");
}

/**
 * The conversations the chat can hand to Settings, and whether this client
 * knows it is signed in.
 *
 * The sheet is rendered by `M1Chat`, which this surface does not own, so the
 * data arrives through a provider at the composition root instead of a prop.
 * `conversations: null` means "not readable right now"; an empty array means
 * the account really has no conversations. Signed-in state comes from the auth
 * user id rather than from the email, because the native flow has no email.
 */
export interface M1ExportSource {
  readonly signedIn: boolean;
  /** How the account signed in, recorded in an exported account file. */
  readonly authMode: "native" | "web";
  readonly conversations: readonly ConversationRecord[] | null;
}

export const M1ExportSourceContext = createContext<M1ExportSource | null>(null);

/** The theme preference as it reaches an export. */
export type M1ExportTheme = "light" | "dark" | "system";

/**
 * The local calendar date. `toISOString` would report the UTC day, which is
 * the wrong "today" for a user in the evening west of Greenwich.
 */
export function exportDate(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/**
 * A filename-safe slug. Accents are folded rather than dropped so "Café notes"
 * stays readable, and anything that is not a Latin letter or digit becomes a
 * single hyphen. An untitled conversation still gets a usable name.
 */
export function conversationSlug(title: string): string {
  const folded = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = folded
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
  return slug === "" ? "conversation" : slug;
}

export function conversationFileName(
  record: Pick<ConversationRecord, "title">,
  now: Date = new Date()
): string {
  return `cottage-${conversationSlug(record.title)}-${exportDate(now)}.md`;
}

export function conversationsFileName(now: Date = new Date()): string {
  return `cottage-conversations-${exportDate(now)}.json`;
}

export function accountFileName(now: Date = new Date()): string {
  return `cottage-export-${exportDate(now)}.json`;
}

/** One line of text: a title with a newline in it must not break the header. */
function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** JSON at a nesting depth, with every line after the first indented. */
function nested(value: unknown, indent: number): string {
  const pad = " ".repeat(indent);
  return JSON.stringify(value, null, 2)
    .split("\n")
    .map((line, index) => (index === 0 ? line : `${pad}${line}`))
    .join("\n");
}

/**
 * The messages a file carries: one path through the branch tree, the same one
 * a reload shows. A conversation is a tree once a turn has been edited, and
 * writing the whole row set oldest-first would interleave two directions with
 * no marker between them. The path keeps the file readable as one conversation.
 */
function exportedMessages(record: ConversationRecord): readonly Message[] {
  return branchPath(record.messages).map((turn) => turn.message);
}

/**
 * One conversation as Markdown chunks, oldest message first. The opening block
 * is also where the file declares that it is plain text, so a copy found later
 * still carries the warning.
 */
export function conversationMarkdown(record: ConversationRecord, now: Date = new Date()): string {
  return conversationParts(record, now).join("");
}

function conversationParts(record: ConversationRecord, now: Date): string[] {
  const messages = exportedMessages(record);
  const parts = [
    `# ${singleLine(record.title) || "Untitled conversation"}\n\n`,
    `Exported from Cottage on ${exportDate(now)}. This file is plain text: anyone who opens it can read the whole conversation.\n\n`,
    `- Conversation: ${record.id}\n`,
    `- Model: ${singleLine(record.model)}\n`,
    `- Started: ${record.createdAt}\n`,
    `- Messages: ${messages.length}\n`
  ];

  for (const message of messages) {
    const speaker = message.role === "user" ? "You" : "Assistant";
    parts.push(
      `\n---\n\n## ${speaker} · ${message.createdAt}\n\n`,
      message.text.replace(/\r\n/g, "\n").trimEnd(),
      "\n"
    );
  }

  return parts;
}

export function conversationMarkdownFile(
  record: ConversationRecord,
  now: Date = new Date()
): ExportFile {
  return {
    fileName: conversationFileName(record, now),
    mime: MARKDOWN_MIME,
    parts: conversationParts(record, now)
  };
}

/**
 * The conversation shape every export uses: role, time, and text per message,
 * plus the facts that identify the conversation. `deviceId`, `status`, and
 * `pinnedAt` stay out: the first is a per-install pseudonym and the other two
 * are local view state, not content. Provenance is content: an archive keeps
 * the link to the origin, and `null` means the chat was never branched.
 */
function conversationJson(record: ConversationRecord) {
  return {
    id: record.id,
    title: record.title,
    model: record.model,
    createdAt: record.createdAt,
    forkedFromConversationId: record.forkedFromConversationId ?? null,
    forkedFromMessageId: record.forkedFromMessageId ?? null,
    messages: exportedMessages(record).map((message) => ({
      role: message.role,
      createdAt: message.createdAt,
      text: message.text
    }))
  };
}

/**
 * A JSON array of conversations in chunks, indented for a member at `indent`.
 * One conversation is stringified at a time, so memory stays proportional to
 * the largest conversation rather than to the whole history.
 */
function conversationArrayParts(records: readonly ConversationRecord[], indent: number): string[] {
  if (records.length === 0) return ["[]"];

  const pad = " ".repeat(indent);
  const parts: string[] = ["["];
  records.forEach((record, index) => {
    parts.push(index === 0 ? "\n" : ",\n");
    parts.push(nested(conversationJson(record), indent + 2));
  });
  parts.push(`\n${pad}]`);
  return parts;
}

/** Every conversation in one JSON archive, newest activity first. */
export function conversationsArchive(
  records: readonly ConversationRecord[],
  now: Date = new Date()
): string {
  return conversationsArchiveParts(records, now).join("");
}

function conversationsArchiveParts(records: readonly ConversationRecord[], now: Date): string[] {
  return [
    `{\n  "schemaVersion": ${EXPORT_SCHEMA_VERSION},\n  "kind": "${CONVERSATIONS_EXPORT_KIND}",\n  "plaintext": true,\n  "exportedAt": "${now.toISOString()}",\n  "conversationCount": ${records.length},\n  "conversations": `,
    ...conversationArrayParts(records, 2),
    "\n}\n"
  ];
}

export function conversationsArchiveFile(
  records: readonly ConversationRecord[],
  now: Date = new Date()
): ExportFile {
  return {
    fileName: conversationsFileName(now),
    mime: JSON_MIME,
    parts: conversationsArchiveParts(records, now)
  };
}

/**
 * Everything the client holds locally for one account, minus the exclusions
 * the module documents at the top.
 */
export interface AccountExportInput {
  readonly email: string | null;
  /** The signed-in state as the client knows it, not an inference from email. */
  readonly signedIn: boolean;
  readonly authMode: "native" | "web";
  readonly historyMode: "local" | "synced";
  readonly theme: M1ExportTheme | null;
  /** The stored display step. It belongs to this browser profile, not the account. */
  readonly textSize: M1TextSize;
  /** The stored instruction preference, not an unsaved draft. */
  readonly instructions: M1Instructions;
  /** `null` when the chat cannot hand over its records right now. */
  readonly conversations: readonly ConversationRecord[] | null;
}

export function accountDataExport(input: AccountExportInput, now: Date = new Date()): string {
  return accountDataParts(input, now).join("");
}

function accountDataParts(input: AccountExportInput, now: Date): string[] {
  const account = {
    email: input.email,
    signedIn: input.signedIn,
    authMode: input.authMode,
    historyMode: input.historyMode
  };
  // Instructions belong to the browser profile, not to the account. The file
  // says so rather than implying they sync.
  const preferences = {
    theme: input.theme,
    textSize: input.textSize,
    instructions:
      input.instructions.kind === "custom"
        ? { kind: "custom", text: input.instructions.text, scope: "this browser profile" }
        : { kind: input.instructions.kind, scope: "this browser profile" }
  };

  return [
    `{\n  "schemaVersion": ${EXPORT_SCHEMA_VERSION},\n  "kind": "${ACCOUNT_EXPORT_KIND}",\n  "plaintext": true,\n  "exportedAt": "${now.toISOString()}",\n  "account": ${nested(account, 2)},\n  "preferences": ${nested(preferences, 2)},\n  "conversations": `,
    ...(input.conversations === null ? ["null"] : conversationArrayParts(input.conversations, 2)),
    "\n}\n"
  ];
}

export function accountDataFile(input: AccountExportInput, now: Date = new Date()): ExportFile {
  return {
    fileName: accountFileName(now),
    mime: JSON_MIME,
    parts: accountDataParts(input, now)
  };
}

/** UTF-8 size of the whole file, without encoding it just to measure it. */
export function exportByteLength(file: ExportFile): number {
  let bytes = 0;
  for (const part of file.parts) {
    for (let index = 0; index < part.length; index += 1) {
      const code = part.charCodeAt(index);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    }
  }
  return bytes;
}
