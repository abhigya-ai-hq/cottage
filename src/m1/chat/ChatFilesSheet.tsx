import { useRef, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { ArrowLeft, ExternalLink, FolderSearch, RefreshCw } from "lucide-react";
import type { WorkspaceEntry, WorkspacePreview } from "@/ports/workspace";
import { useIsCompactLayout } from "../useIsCompactLayout";
import { formatFileSize, type ProjectFilesState } from "../project/ProjectHome";
import { M1Button } from "../ui/M1Button";
import { M1IconButton } from "../ui/M1IconButton";
import { M1Sheet } from "../ui/M1Sheet";
import { FilePreview } from "./FilePreview";
import { FileTypeIcon } from "./FileTypeIcon";
import { fileTypeInfo } from "./fileLanguage";
import { FilesBreadcrumb, type FilesCrumb } from "./FilesBreadcrumb";
import { clampFilesPanelWidth, FILES_PANEL_MAX, FILES_PANEL_MIN } from "./filesPanelWidth";

/** The top level of the chat's workspace, or a sentence saying why it is not here. */
export type ChatFilesState = ProjectFilesState;

/**
 * One file's read, as the sheet shows it. The shell owns the read; this is
 * what it hands over while the read is in flight, after it lands, or when it
 * cannot be shown.
 */
export interface ChatFilePreview {
  name: string;
  path: string;
  size: number;
  file: WorkspacePreview | null;
  state: "loading" | "ready" | "unavailable";
  notice?: string | null;
  onBack: () => void;
  onOpenExternally: () => void;
}

export interface ChatFilesSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** One level of the current folder. Null while there is nothing to list yet. */
  entries: readonly WorkspaceEntry[] | null;
  state: ChatFilesState;
  /** The folders opened from the root. Empty means the workspace root. */
  trail?: readonly FilesCrumb[];
  onFilesBack?: () => void;
  onFilesCrumb?: (index: number) => void;
  /**
   * One file, read by the shell. Present means the sheet is showing that file
   * instead of the listing; absent is today's list, unchanged.
   */
  preview?: ChatFilePreview | null;
  /** A quiet line for an open or reveal the system refused. */
  notice?: string | null;
  /**
   * A file row's own action. Without it a file row keeps opening externally,
   * so a caller that has no preview yet still lists and opens as before.
   */
  onPreview?: (entry: WorkspaceEntry) => void;
  onOpen: (entry: WorkspaceEntry) => void;
  onReveal: (entry: WorkspaceEntry) => void;
  onRefresh: () => void;
  /** Desktop side-panel width. Absent uses `M1Sheet`'s default. */
  width?: number;
  onWidthChange?: (width: number) => void;
  /** The header control focus returns to when the surface closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  testId?: string;
}

const QUIET_LINE = "text-m1-sm leading-5 text-m1-ink-2";

/**
 * The row is a 44 px target on a phone and 36 px from `md`, the same step the
 * project page uses. The name truncates; the size holds its column so a folder
 * without one still lines up with the files below it.
 */
const ROW =
  "flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface md:min-h-9";

/**
 * The files one chat produced, at the top of its workspace.
 *
 * Presentational by contract: the shell reads the listing and every file, and
 * owns the port calls, so a row can only ever name a path the listing reported.
 * The surface lists one level, previews a file in place, opens a file with its
 * default application, or shows it in the system file manager. It never reads,
 * renames, deletes, uploads, or recurses; the text it draws is handed to it.
 *
 * It composes `M1Sheet`, so the scrim, focus trap, exit, and Escape behaviour
 * live in one place. A phone gets the bottom sheet; a desk gets the side panel.
 */
export function ChatFilesSheet({
  open,
  onOpenChange,
  entries,
  state,
  trail = [],
  onFilesBack = () => {},
  onFilesCrumb = () => {},
  preview = null,
  notice = null,
  onPreview,
  onOpen,
  onReveal,
  onRefresh,
  width,
  onWidthChange,
  returnFocusRef,
  testId = "m1-chat-files-sheet"
}: ChatFilesSheetProps) {
  const compact = useIsCompactLayout();
  const listed = state === "ready" ? (entries ?? []) : [];
  const empty = state === "ready" && listed.length === 0;
  const loading = state === "idle" || state === "loading";
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  function beginResize(event: PointerEvent<HTMLDivElement>): void {
    if (compact || width === undefined) return;
    drag.current = { startX: event.clientX, startWidth: width };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveResize(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current === null) return;
    const next = drag.current.startWidth + (drag.current.startX - event.clientX);
    onWidthChange?.(clampFilesPanelWidth(next));
  }

  function endResize(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current === null) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function keyResize(event: KeyboardEvent<HTMLDivElement>): void {
    if (width === undefined || onWidthChange === undefined) return;
    const next =
      event.key === "ArrowLeft"
        ? width + 16
        : event.key === "ArrowRight"
          ? width - 16
          : event.key === "Home"
            ? FILES_PANEL_MIN
            : event.key === "End"
              ? FILES_PANEL_MAX
              : null;
    if (next === null) return;
    event.preventDefault();
    onWidthChange(clampFilesPanelWidth(next));
  }

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={preview === null ? "Files from this chat" : preview.name}
      description={preview === null ? "Browse this chat's folder." : "Read-only preview."}
      side={compact ? "bottom" : "right"}
      square
      width={width}
      returnFocusRef={returnFocusRef}
      testId={testId}
      footer={
        preview === null ? (
          <div className="flex justify-end">
            <M1Button
              variant="ghost"
              size="sm"
              data-testid="m1-chat-files-refresh"
              onClick={onRefresh}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </M1Button>
          </div>
        ) : (
          <div className="flex justify-end">
            <M1Button
              variant="secondary"
              size="sm"
              data-testid="m1-chat-files-open"
              onClick={preview.onOpenExternally}
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              Open
            </M1Button>
          </div>
        )
      }
    >
      <>
        {compact || width === undefined ? null : (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize files panel"
            data-testid="m1-chat-files-resize"
            tabIndex={0}
            onPointerDown={beginResize}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onKeyDown={keyResize}
            className="absolute inset-y-0 left-0 z-10 w-3 cursor-col-resize touch-none bg-transparent after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-m1-line after:transition-colors after:duration-120 after:ease-m1-out hover:after:bg-m1-signal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
          />
        )}

        {preview === null ? (
          <div className="flex flex-col gap-4">
            <FilesBreadcrumb
              trail={trail}
              onOpen={onFilesCrumb}
              onBack={onFilesBack}
              testId="m1-chat-files-breadcrumb"
            />

            {notice === null ? null : (
              <p role="status" data-testid="m1-chat-files-notice" className={QUIET_LINE}>
                {notice}
              </p>
            )}

            {loading ? (
              <p data-testid="m1-chat-files-loading" className={QUIET_LINE}>
                Reading the folder…
              </p>
            ) : null}

            {state === "unavailable" ? (
              <p data-testid="m1-chat-files-unavailable" className={QUIET_LINE}>
                {trail.length > 0
                  ? "That folder could not be read."
                  : "This chat's files aren't on this device."}
              </p>
            ) : null}

            {empty ? (
              <p data-testid="m1-chat-files-empty" className={QUIET_LINE}>
                {trail.length > 0
                  ? "This folder is empty."
                  : "No files yet. Files the agent writes in this chat appear here."}
              </p>
            ) : null}

            {listed.length === 0 ? null : (
              <ul className="flex flex-col gap-1">
                {listed.map((entry) => (
                  <li
                    key={entry.path}
                    data-testid="m1-chat-file"
                    className="flex min-w-0 items-center gap-2"
                  >
                    <button
                      type="button"
                      aria-label={
                        entry.isDir || onPreview === undefined
                          ? `Open ${entry.name}`
                          : `Preview ${entry.name}`
                      }
                      title={entry.name}
                      onClick={() =>
                        entry.isDir || onPreview === undefined ? onOpen(entry) : onPreview(entry)
                      }
                      className={ROW}
                    >
                      <FileTypeIcon name={entry.name} isDir={entry.isDir} />
                      <span className="min-w-0 flex-1 truncate text-m1-sm font-medium text-m1-ink-2">
                        {entry.name}
                      </span>
                      {entry.isDir ? null : (
                        <span className="w-10 shrink-0 text-right text-m1-2xs uppercase tracking-[0.06em] text-m1-ink-3">
                          {fileTypeInfo(entry.name).label}
                        </span>
                      )}
                      <span className="m1-tabular w-16 shrink-0 text-right text-m1-xs leading-5 text-m1-ink-3">
                        {entry.isDir ? "" : formatFileSize(entry.size)}
                      </span>
                    </button>
                    <M1IconButton
                      aria-label={`Show ${entry.name} in folder`}
                      title="Show in folder"
                      onClick={() => onReveal(entry)}
                    >
                      <FolderSearch aria-hidden="true" />
                    </M1IconButton>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex">
              <M1Button
                variant="ghost"
                size={compact ? "lg" : "sm"}
                data-testid="m1-chat-files-back"
                onClick={preview.onBack}
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                Back to files
              </M1Button>
            </div>

            <p
              data-testid="m1-chat-files-preview-path"
              title={preview.path}
              className="text-m1-sm leading-5 font-mono text-m1-ink-3 truncate"
            >
              {preview.path}
            </p>

            {preview.state === "loading" ? (
              <p data-testid="m1-chat-files-preview-loading" className="text-m1-sm text-m1-ink-2">
                Reading the file…
              </p>
            ) : null}

            {preview.state === "unavailable" ? (
              <p data-testid="m1-chat-files-preview-unavailable" className={QUIET_LINE}>
                {preview.notice ?? "This file can't be shown here. Open it instead."}
              </p>
            ) : null}

            {preview.state === "ready" && preview.file === null ? (
              <p data-testid="m1-chat-files-preview-unavailable" className={QUIET_LINE}>
                {preview.notice ?? "This file can't be shown here. Open it instead."}
              </p>
            ) : null}

            {preview.state === "ready" && preview.file !== null ? (
              <FilePreview preview={preview.file} />
            ) : null}
          </div>
        )}
      </>
    </M1Sheet>
  );
}
