/**
 * The top level of a conversation's workspace, and one file inside it.
 *
 * The native runtime owns the folder: it is the directory the agent runs in,
 * either an app-managed folder per conversation or one the person chose. This
 * port asks what is in it, and reads one file as a bounded text preview. A
 * listing is one level deep, sorted directories-first, capped, and carries no
 * file contents; a read carries the text and never the whole file when it is
 * larger than the runtime's preview cap.
 *
 * A browser has no native shell and therefore no conversation workspace, so no
 * realm other than native implements this port.
 */

/** The native refusal when a binary file is too large to preview. */
export const WORKSPACE_PREVIEW_TOO_LARGE = "agent-preview-too-large";

export interface WorkspaceEntry {
  readonly name: string;
  readonly path: string;
  readonly isDir: boolean;
  readonly size: number;
  readonly modifiedMs: number | null;
}

/**
 * One file inside a conversation's workspace.
 *
 * `size` is the file's length on disk, so it says how much was left out when
 * `truncated` is true. `text` is the file's own text up to the runtime's cap.
 */
export interface WorkspaceFile {
  readonly name: string;
  readonly path: string;
  readonly text: string;
  readonly size: number;
  readonly truncated: boolean;
}

/** One page of a PDF preview, already rendered to a PNG data URL. */
export interface PreviewPage {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

/**
 * What the panel can draw for one file. A text preview is bounded; an image is
 * its bytes as a data URL; a PDF is its first pages rendered to PNG. The
 * tagged union keeps each shape exact, so a malformed reply cannot become a
 * broken image or a blank page.
 */
export type WorkspacePreview =
  | {
      readonly kind: "text";
      readonly name: string;
      readonly path: string;
      readonly size: number;
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "image";
      readonly name: string;
      readonly path: string;
      readonly size: number;
      readonly mimeType: string;
      readonly dataUrl: string;
    }
  | {
      readonly kind: "pdf";
      readonly name: string;
      readonly path: string;
      readonly size: number;
      readonly pages: readonly PreviewPage[];
      readonly pageCount: number;
      readonly truncatedPages: boolean;
    };

export interface WorkspacePort {
  list(conversationId: string, path?: string | null): Promise<readonly WorkspaceEntry[]>;
  read(conversationId: string, path: string): Promise<WorkspaceFile>;
  preview(conversationId: string, path: string): Promise<WorkspacePreview>;
}
