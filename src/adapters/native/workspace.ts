/**
 * Native workspace: `agent_workspace_entries` and `agent_workspace_read` over
 * IPC.
 *
 * Rust resolves the conversation's folder, lists it, or reads one file as a
 * bounded text preview, and serialises camelCase fields. The replies are
 * validated here rather than trusted: a renamed, missing, or mistyped field
 * would otherwise render as `undefined` in the folder view or the preview. A
 * malformed reply throws one fixed error, and an invoke rejection
 * (`agent-not-started`, `agent-workspace-unavailable`) is passed through
 * unchanged for the caller to classify.
 */

import type { Invoke } from "@/platform/invoke";
import type {
  PreviewPage,
  WorkspaceEntry,
  WorkspaceFile,
  WorkspacePort,
  WorkspacePreview
} from "@/ports/workspace";

export const NATIVE_WORKSPACE_ENTRIES_COMMAND = "agent_workspace_entries";
export const NATIVE_WORKSPACE_READ_COMMAND = "agent_workspace_read";
export const NATIVE_WORKSPACE_PREVIEW_COMMAND = "agent_workspace_preview";

/** Fixed copy: a listing reply that is not the promised shape is a client failure. */
export const INVALID_WORKSPACE_REPLY = "The workspace listing reply was not valid.";

/** Fixed copy for a file preview reply, which is a different reply entirely. */
export const INVALID_WORKSPACE_FILE_REPLY = "The workspace file reply was not valid.";

/** Fixed copy for the tagged rich preview. */
export const INVALID_WORKSPACE_PREVIEW_REPLY = "The workspace preview reply was not valid.";

/** The fixed failure a malformed listing reply raises. */
export class WorkspaceReplyError extends Error {
  constructor() {
    super(INVALID_WORKSPACE_REPLY);
    this.name = "WorkspaceReplyError";
  }
}

/** The fixed failure a malformed file reply raises. */
export class WorkspaceFileReplyError extends Error {
  constructor() {
    super(INVALID_WORKSPACE_FILE_REPLY);
    this.name = "WorkspaceFileReplyError";
  }
}

/** The fixed failure a malformed rich-preview reply raises. */
export class WorkspacePreviewError extends Error {
  constructor() {
    super(INVALID_WORKSPACE_PREVIEW_REPLY);
    this.name = "WorkspacePreviewError";
  }
}

const ENTRY_FIELDS = ["name", "path", "isDir", "size", "modifiedMs"] as const;
const FILE_FIELDS = ["name", "path", "text", "size", "truncated"] as const;
const PREVIEW_TEXT_FIELDS = ["kind", "name", "path", "size", "text", "truncated"] as const;
const PREVIEW_IMAGE_FIELDS = ["kind", "name", "path", "size", "mimeType", "dataUrl"] as const;
const PREVIEW_PDF_FIELDS = [
  "kind",
  "name",
  "path",
  "size",
  "pages",
  "pageCount",
  "truncatedPages"
] as const;
const PREVIEW_PAGE_FIELDS = ["dataUrl", "width", "height"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  );
}

function isExactRecord(
  value: unknown,
  fields: readonly string[]
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => keys.includes(field));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function parseEntry(value: unknown): WorkspaceEntry {
  if (!isExactRecord(value, ENTRY_FIELDS)) throw new WorkspaceReplyError();

  const { name, path, isDir, size, modifiedMs } = value;
  if (!isNonEmptyString(name)) throw new WorkspaceReplyError();
  if (!isNonEmptyString(path)) throw new WorkspaceReplyError();
  if (typeof isDir !== "boolean") throw new WorkspaceReplyError();
  if (!isCount(size)) throw new WorkspaceReplyError();
  if (modifiedMs !== null && !isCount(modifiedMs)) throw new WorkspaceReplyError();

  return { name, path, isDir, size, modifiedMs };
}

/** Check the exact shape the runtime promises, and nothing else. */
export function parseWorkspaceEntries(payload: unknown): readonly WorkspaceEntry[] {
  if (!Array.isArray(payload)) throw new WorkspaceReplyError();
  return payload.map(parseEntry);
}

/** Check the exact shape of one file preview. */
export function parseWorkspaceFile(payload: unknown): WorkspaceFile {
  if (!isExactRecord(payload, FILE_FIELDS)) throw new WorkspaceFileReplyError();

  const { name, path, text, size, truncated } = payload;
  if (!isNonEmptyString(name)) throw new WorkspaceFileReplyError();
  if (!isNonEmptyString(path)) throw new WorkspaceFileReplyError();
  if (typeof text !== "string") throw new WorkspaceFileReplyError();
  if (!isCount(size)) throw new WorkspaceFileReplyError();
  if (typeof truncated !== "boolean") throw new WorkspaceFileReplyError();

  return { name, path, text, size, truncated };
}

function parsePreviewPage(value: unknown): PreviewPage {
  if (!isExactRecord(value, PREVIEW_PAGE_FIELDS)) throw new WorkspacePreviewError();
  const { dataUrl, width, height } = value;
  if (!isNonEmptyString(dataUrl) || !dataUrl.startsWith("data:image/png;base64,")) {
    throw new WorkspacePreviewError();
  }
  if (!isCount(width) || width === 0 || !isCount(height) || height === 0) {
    throw new WorkspacePreviewError();
  }
  return { dataUrl, width, height };
}

/** Check the exact shape of one tagged rich preview. */
export function parseWorkspacePreview(payload: unknown): WorkspacePreview {
  if (!isRecord(payload) || typeof payload.kind !== "string") throw new WorkspacePreviewError();

  if (payload.kind === "text") {
    if (!isExactRecord(payload, PREVIEW_TEXT_FIELDS)) throw new WorkspacePreviewError();
    const { name, path, size, text, truncated } = payload;
    if (!isNonEmptyString(name) || !isNonEmptyString(path)) throw new WorkspacePreviewError();
    if (!isCount(size) || typeof text !== "string" || typeof truncated !== "boolean") {
      throw new WorkspacePreviewError();
    }
    return { kind: "text", name, path, size, text, truncated };
  }

  if (payload.kind === "image") {
    if (!isExactRecord(payload, PREVIEW_IMAGE_FIELDS)) throw new WorkspacePreviewError();
    const { name, path, size, mimeType, dataUrl } = payload;
    if (!isNonEmptyString(name) || !isNonEmptyString(path)) throw new WorkspacePreviewError();
    if (!isCount(size) || !isNonEmptyString(mimeType)) throw new WorkspacePreviewError();
    if (!isNonEmptyString(dataUrl) || !dataUrl.startsWith(`data:${mimeType};base64,`)) {
      throw new WorkspacePreviewError();
    }
    return { kind: "image", name, path, size, mimeType, dataUrl };
  }

  if (payload.kind === "pdf") {
    if (!isExactRecord(payload, PREVIEW_PDF_FIELDS)) throw new WorkspacePreviewError();
    const { name, path, size, pages, pageCount, truncatedPages } = payload;
    if (!isNonEmptyString(name) || !isNonEmptyString(path)) throw new WorkspacePreviewError();
    if (!isCount(size) || !isCount(pageCount) || pageCount === 0) {
      throw new WorkspacePreviewError();
    }
    if (typeof truncatedPages !== "boolean" || !Array.isArray(pages) || pages.length === 0) {
      throw new WorkspacePreviewError();
    }
    return {
      kind: "pdf",
      name,
      path,
      size,
      pages: pages.map(parsePreviewPage),
      pageCount,
      truncatedPages
    };
  }

  throw new WorkspacePreviewError();
}

export function createNativeWorkspacePort(invoke: Invoke): WorkspacePort {
  return {
    async list(conversationId: string, path?: string | null): Promise<readonly WorkspaceEntry[]> {
      const args =
        path === undefined || path === null ? { conversationId } : { conversationId, path };
      return parseWorkspaceEntries(await invoke(NATIVE_WORKSPACE_ENTRIES_COMMAND, args));
    },

    async read(conversationId: string, path: string): Promise<WorkspaceFile> {
      return parseWorkspaceFile(
        await invoke(NATIVE_WORKSPACE_READ_COMMAND, { conversationId, path })
      );
    },

    async preview(conversationId: string, path: string): Promise<WorkspacePreview> {
      return parseWorkspacePreview(
        await invoke(NATIVE_WORKSPACE_PREVIEW_COMMAND, { conversationId, path })
      );
    }
  };
}
