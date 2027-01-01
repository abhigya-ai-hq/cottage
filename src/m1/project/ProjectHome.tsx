/**
 * A project as a place, not only a folder in the rail.
 *
 * One reading column: the project's name, its instructions, the folder new
 * sessions run in, its chats, and the files the agent produced. The page owns
 * its own transient edit state; every fact comes from the shell, and every
 * change is a callback the shell persists.
 *
 * The folder card is absent in a browser: there is no agent workspace to point
 * at, so the page does not promise one. File contents are never read here — the
 * listing carries names, paths, and sizes only, and a file opens through the
 * shell's opener port.
 */

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode
} from "react";
import { ArrowLeft, ChevronRight, FolderOpen, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { cn } from "@/utils/utils";
import type { WorkspaceEntry } from "@/ports/workspace";
import type { ConversationRecord, ProjectRecord } from "../conversationStore";
import { PROJECT_INSTRUCTIONS_MAX_LENGTH, PROJECT_INSTRUCTIONS_TOO_LONG } from "../evoluSchema";
import { moveMenuFocus } from "../shell/menuFocus";
import { FileTypeIcon } from "@/m1/chat/FileTypeIcon";
import { fileTypeInfo } from "@/m1/chat/fileLanguage";
import { M1Button } from "../ui/M1Button";
import { M1Field, M1Textarea } from "../ui/M1Field";
import { M1IconButton } from "../ui/M1IconButton";
import { FilesBreadcrumb, type FilesCrumb } from "../chat/FilesBreadcrumb";

/** Chats shown before `Show all`. The row count the reader sees at rest. */
export const PROJECT_CHATS_VISIBLE = 5;

const CARD_CLASS = "rounded-m1-md border border-m1-line bg-m1-surface p-2";
/** The file explorer is square; every other card on the page keeps its radius. */
const FILES_CARD_CLASS = "border border-m1-line bg-m1-surface p-2";

const SECTION_LABEL_CLASS =
  "text-m1-2xs font-medium uppercase leading-4 tracking-[0.06em] text-m1-ink-3";

const ROW_CLASS =
  "flex min-h-11 w-full min-w-0 items-center gap-2 rounded-m1-sm px-2 text-left text-m1-sm font-medium text-m1-ink-2 transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-9";

const MENU_ITEM_CLASS =
  "flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm font-medium text-m1-ink-2 transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8";

/**
 * The line that opens a collapsed empty section: its heading, the `Not set`
 * state, and a chevron. The row is 44px on touch and 32px on desktop, so the
 * touch target floor holds without padding out the desktop rhythm.
 */
const DISCLOSURE_SUMMARY_CLASS =
  "flex min-h-11 w-full cursor-pointer select-none list-none items-center gap-2 rounded-m1-xs text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text [&::-webkit-details-marker]:hidden md:min-h-8";

/** One file or folder the agent produced, as the workspace listing reports it. */
export type ProjectFile = WorkspaceEntry;

/** The folder controls. Null hides the section on a surface with no agent. */
export interface ProjectFolderControls {
  readonly root: string | null;
  /** True once a conversation in this project has run: the root is for new chats. */
  readonly appliesToNewChats: boolean;
  readonly onChoose: () => void;
  readonly onChange: () => void;
  readonly onOpen: () => void;
}

export type ProjectFilesState = "idle" | "loading" | "ready" | "unavailable";

export interface ProjectHomeProps {
  project: ProjectRecord;
  /** This project's conversations, newest first. */
  conversations: readonly ConversationRecord[];
  /** The top level of the project folder, or null when nothing could be read. */
  files: readonly ProjectFile[] | null;
  filesState: ProjectFilesState;
  /** The folders opened from the project's workspace root. */
  filesTrail?: readonly FilesCrumb[];
  onOpenFolder?: (folder: ProjectFile) => void;
  onFilesBack?: () => void;
  onFilesCrumb?: (index: number) => void;
  folder: ProjectFolderControls | null;
  /** A quiet line for a folder or file action that was refused. */
  notice?: string | null;
  /** A back control is drawn when the rail is collapsed and nothing else returns. */
  showBack?: boolean;
  onBack: () => void;
  onNewChat: () => void;
  onOpenConversation: (conversationId: string) => void;
  onOpenFile: (file: ProjectFile) => void;
  /** Draws a file in the shared preview surface. Falls back to `onOpenFile`. */
  onPreviewFile?: (file: ProjectFile) => void;
  onRevealFile: (file: ProjectFile) => void;
  onRename: (name: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onSaveInstructions: (text: string | null) => Promise<void>;
}

/** `12 KB`, `4.2 MB`; empty for a size the listing could not report. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) return `${Math.round(kilobytes)} KB`;
  const megabytes = kilobytes / 1024;
  return `${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}

/** A section label and its card, so the four sections share one rhythm. */
function Section({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className={SECTION_LABEL_CLASS}>
        {label}
      </h2>
      {children}
    </section>
  );
}

export function ProjectHome({
  project,
  conversations,
  files,
  filesState,
  filesTrail = [],
  onOpenFolder = () => {},
  onFilesBack = () => {},
  onFilesCrumb = () => {},
  folder,
  notice = null,
  showBack = false,
  onBack,
  onNewChat,
  onOpenConversation,
  onOpenFile,
  onPreviewFile = onOpenFile,
  onRevealFile,
  onRename,
  onDelete,
  onSaveInstructions
}: ProjectHomeProps) {
  const idBase = useId();
  const instructionsId = `${idBase}-instructions`;
  const folderId = `${idBase}-folder`;
  const chatsId = `${idBase}-chats`;
  const filesId = `${idBase}-files`;
  const countId = `${idBase}-count`;

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [instructionNotice, setInstructionNotice] = useState<string | null>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(project.name);
  const [renameNotice, setRenameNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showAllChats, setShowAllChats] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const kebabRef = useRef<HTMLButtonElement>(null);
  const firstMenuItemRef = useRef<HTMLButtonElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const restoreKebabRef = useRef(false);
  const restoreEditRef = useRef(false);

  const actionError = renameNotice;

  // The page replaces the transcript in the same column. Focus lands on the
  // page itself so the next Tab starts here and the reader is told what opened.
  useEffect(() => {
    rootRef.current?.focus();
  }, [project.id]);

  useEffect(() => {
    if (!menuOpen || typeof document === "undefined") return;
    const close = (event: MouseEvent) => {
      if (!rowRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);

  useEffect(() => {
    if (menuOpen) firstMenuItemRef.current?.focus();
  }, [menuOpen]);

  // Finishing a rename returns focus to the control that started it. A rename
  // that saved nothing leaves the title in place, so the kebab still exists.
  useEffect(() => {
    if (renaming || confirming) return;
    if (!restoreKebabRef.current) return;
    restoreKebabRef.current = false;
    kebabRef.current?.focus();
  }, [confirming, renaming]);

  // The delete confirmation replaces the menu that opened it, so its Cancel
  // takes focus rather than dropping the keyboard on BODY.
  useEffect(() => {
    if (confirming) cancelDeleteRef.current?.focus();
  }, [confirming]);

  // The edit form replaces the Edit button; leaving it returns focus there.
  useEffect(() => {
    if (editing || !restoreEditRef.current) return;
    restoreEditRef.current = false;
    editButtonRef.current?.focus();
  }, [editing]);

  const instructions = project.instructions;
  const count = Array.from(draft).length;
  const visibleChats = showAllChats ? conversations : conversations.slice(0, PROJECT_CHATS_VISIBLE);

  function beginEdit(): void {
    setDraft(instructions ?? "");
    setInstructionNotice(null);
    setEditing(true);
  }

  function cancelEdit(): void {
    restoreEditRef.current = true;
    setEditing(false);
    setInstructionNotice(null);
  }

  async function saveInstructions(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const trimmed = draft.trim();
    if (Array.from(trimmed).length > PROJECT_INSTRUCTIONS_MAX_LENGTH) {
      setInstructionNotice(PROJECT_INSTRUCTIONS_TOO_LONG);
      return;
    }
    setSaving(true);
    setInstructionNotice(null);
    try {
      await onSaveInstructions(trimmed === "" ? null : trimmed);
      restoreEditRef.current = true;
      setEditing(false);
    } catch {
      setInstructionNotice("Couldn't save the instructions.");
    } finally {
      setSaving(false);
    }
  }

  function beginRename(): void {
    setMenuOpen(false);
    setRenameNotice(null);
    setNameDraft(project.name);
    setRenaming(true);
  }

  function cancelRename(): void {
    restoreKebabRef.current = true;
    setRenaming(false);
    setRenameNotice(null);
  }

  async function saveRename(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const next = nameDraft.trim();
    if (next === "" || next === project.name) {
      cancelRename();
      return;
    }
    try {
      await onRename(next);
      restoreKebabRef.current = true;
      setRenaming(false);
      setRenameNotice(null);
    } catch {
      setRenameNotice("Couldn't rename the project.");
    }
  }

  function beginDelete(): void {
    setMenuOpen(false);
    setRenameNotice(null);
    setConfirming(true);
  }

  function cancelDelete(): void {
    restoreKebabRef.current = true;
    setConfirming(false);
  }

  async function deleteProject(): Promise<void> {
    if (deleting) return;
    setDeleting(true);
    try {
      await onDelete();
    } catch {
      setDeleting(false);
      setConfirming(false);
      setRenameNotice("Couldn't delete the project.");
    }
  }

  function closeMenu(restoreFocus: boolean): void {
    setMenuOpen(false);
    if (restoreFocus) kebabRef.current?.focus();
  }

  function handleMenuKey(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    moveMenuFocus(event);
  }

  const titleRow = renaming ? (
    <form className="flex min-w-0 flex-1 flex-col gap-2" onSubmit={saveRename}>
      <M1Field
        label="Project name"
        value={nameDraft}
        autoFocus
        onChange={(event) => setNameDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          cancelRename();
        }}
      />
      <div className="flex items-center justify-end gap-2">
        <M1Button variant="secondary" size="md" onClick={cancelRename}>
          Cancel
        </M1Button>
        <M1Button type="submit" variant="primary" size="md">
          Save
        </M1Button>
      </div>
    </form>
  ) : (
    <div ref={rowRef} className="flex min-w-0 flex-wrap items-start gap-2">
      {showBack ? (
        <M1IconButton aria-label="Back to thread" onClick={onBack}>
          <ArrowLeft />
        </M1IconButton>
      ) : null}
      <h1
        data-testid="m1-project-title"
        title={project.name}
        className="min-w-48 flex-1 truncate text-m1-display font-semibold text-m1-ink"
      >
        {project.name}
      </h1>
      {/* The 30px name and two actions do not share a 390 row: below that width
          the actions wrap to their own right-aligned line instead of truncating
          the project's name to a stub. */}
      <div className="relative ml-auto flex shrink-0 items-center gap-3">
        <M1Button variant="secondary" size="md" onClick={onNewChat}>
          New thread
        </M1Button>
        <M1IconButton
          ref={kebabRef}
          aria-label={`Project actions for ${project.name}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => {
            setRenameNotice(null);
            setMenuOpen((open) => !open);
          }}
        >
          <MoreHorizontal />
        </M1IconButton>
        {menuOpen ? (
          <div
            role="menu"
            aria-label={`Project actions for ${project.name}`}
            onKeyDown={handleMenuKey}
            className="m1-popover absolute right-0 top-[calc(100%+0.125rem)] z-20 w-40 rounded-m1-lg border border-m1-line bg-m1-surface p-1"
          >
            <button
              ref={firstMenuItemRef}
              type="button"
              role="menuitem"
              aria-label={`Rename project ${project.name}`}
              onClick={beginRename}
              className={MENU_ITEM_CLASS}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
              <span>Rename</span>
            </button>
            <button
              type="button"
              role="menuitem"
              aria-label={`Delete project ${project.name}`}
              onClick={beginDelete}
              className={cn(MENU_ITEM_CLASS, "text-m1-danger hover:bg-m1-danger-soft")}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
              <span>Delete</span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );

  // The page is the reading column, so on a phone it owns the 16px gutter on
  // both sides. A one-sided reserved scrollbar takes 11px off the right edge
  // only, which pulls the centred 680px column 5.5px left of the page's axis at
  // every width from `md` up. So below `md` the bar is hidden and no gutter is
  // reserved, and from `md` up the reserve is symmetric: `stable both-edges`
  // keeps the column's centre on the page's centre and still draws the bar.
  const instructionsCard = (
    <div className={cn(CARD_CLASS, "flex flex-col gap-2")}>
      {editing ? (
        <form className="flex flex-col gap-2" onSubmit={saveInstructions}>
          <M1Textarea
            label={<span className="sr-only">Project instructions</span>}
            labelTrailing={
              <span id={countId} className="m1-tabular shrink-0 text-m1-xs leading-5 text-m1-ink-3">
                {count} / {PROJECT_INSTRUCTIONS_MAX_LENGTH}
              </span>
            }
            aria-describedby={countId}
            value={draft}
            rows={4}
            autoFocus
            onChange={(event) => {
              setDraft(event.target.value);
              setInstructionNotice(null);
            }}
            error={instructionNotice ?? undefined}
          />
          <div className="flex items-center justify-end gap-3">
            <M1Button variant="secondary" size="md" onClick={cancelEdit}>
              Cancel
            </M1Button>
            <M1Button type="submit" variant="primary" size="md" disabled={saving}>
              Save
            </M1Button>
          </div>
        </form>
      ) : instructions === null ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-2">
          <p className="min-w-0 text-m1-sm leading-5 text-m1-ink-2">No project instructions yet.</p>
          <M1Button
            ref={editButtonRef}
            data-testid="m1-project-instructions-edit"
            variant="secondary"
            size="sm"
            onClick={beginEdit}
          >
            Add instructions
          </M1Button>
        </div>
      ) : (
        <>
          <p
            data-testid="m1-project-instructions"
            className="line-clamp-3 whitespace-pre-wrap px-2 text-m1-body text-m1-ink"
          >
            {instructions}
          </p>
          <div className="flex justify-end px-2">
            <M1Button
              ref={editButtonRef}
              data-testid="m1-project-instructions-edit"
              variant="ghost"
              size="sm"
              onClick={beginEdit}
            >
              Edit
            </M1Button>
          </div>
        </>
      )}
      <p className="px-2 text-m1-xs leading-5 text-m1-ink-3">Applies to new threads.</p>
    </div>
  );

  const folderCard =
    folder === null ? null : (
      <div className={cn(CARD_CLASS, "flex flex-col gap-2")}>
        <div className="flex flex-col gap-1 px-2">
          {folder.root === null ? (
            <p className="text-m1-sm leading-5 text-m1-ink-2">
              Cottage uses its own folder until you choose one.
            </p>
          ) : (
            <>
              <p
                data-testid="m1-project-folder-path"
                className="m1-mono break-all text-m1-sm leading-5 text-m1-ink-2"
              >
                {folder.root}
              </p>
              {folder.appliesToNewChats ? (
                <p className="text-m1-xs leading-5 text-m1-ink-3">
                  New threads use this folder. Existing threads keep their current folder.
                </p>
              ) : null}
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-4 px-2">
          <M1Button
            variant="secondary"
            size="sm"
            onClick={folder.root === null ? folder.onChoose : folder.onChange}
          >
            {folder.root === null ? "Choose folder…" : "Change"}
          </M1Button>
          {folder.root === null ? null : (
            <M1Button variant="ghost" size="sm" onClick={folder.onOpen}>
              Open folder
            </M1Button>
          )}
        </div>
      </div>
    );

  return (
    <div
      ref={rootRef}
      id="m1-project-home"
      data-testid="m1-project-home"
      tabIndex={-1}
      aria-label={project.name}
      className="m1-scroll flex min-h-0 min-w-0 flex-1 justify-center overflow-y-auto overflow-x-clip focus:outline-none ![scrollbar-gutter:auto] md:![scrollbar-gutter:stable_both-edges] [@media(max-width:767px)]:![scrollbar-width:none] [@media(max-width:767px)]:[&::-webkit-scrollbar]:hidden"
    >
      <div className="flex w-full max-w-[680px] flex-col gap-4 px-4 py-6 md:px-6 md:py-8">
        <header className="flex flex-col gap-2 pb-2">
          {titleRow}
          {actionError !== null ? (
            <p role="status" className="px-2 text-m1-sm leading-5 text-m1-danger">
              {actionError}
            </p>
          ) : null}
          {notice !== null ? (
            <p role="status" className="px-2 text-m1-sm leading-5 text-m1-ink-2">
              {notice}
            </p>
          ) : null}
          {confirming ? (
            <div
              role="alertdialog"
              aria-label={`Delete project ${project.name}`}
              className={cn(CARD_CLASS, "flex flex-col gap-2")}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                cancelDelete();
              }}
            >
              <p className="px-2 text-m1-sm leading-5 text-m1-ink-2">
                Delete this project? Its threads are kept.
              </p>
              <div className="flex items-center justify-end gap-3 px-2">
                <M1Button
                  ref={cancelDeleteRef}
                  data-testid="m1-project-delete-cancel"
                  variant="secondary"
                  size="md"
                  onClick={cancelDelete}
                  disabled={deleting}
                >
                  Cancel
                </M1Button>
                <M1Button variant="danger" size="md" onClick={deleteProject} disabled={deleting}>
                  Delete
                </M1Button>
              </div>
            </div>
          ) : null}
        </header>

        {instructions === null && !editing ? (
          <section aria-labelledby={instructionsId} className="flex flex-col gap-2">
            <details
              data-testid="m1-project-instructions-disclosure"
              className="group flex flex-col gap-2"
            >
              <summary className={DISCLOSURE_SUMMARY_CLASS}>
                <ChevronRight
                  className="h-3 w-3 shrink-0 text-m1-ink-3 transition-transform duration-120 ease-m1-out group-open:rotate-90"
                  aria-hidden="true"
                  strokeWidth={1.75}
                />
                <h2 id={instructionsId} className={SECTION_LABEL_CLASS}>
                  Instructions
                </h2>
                <span className="text-m1-2xs leading-4 text-m1-ink-3">Not set</span>
              </summary>
              {instructionsCard}
            </details>
          </section>
        ) : (
          <Section id={instructionsId} label="Instructions">
            {instructionsCard}
          </Section>
        )}

        {folder === null ? null : folder.root === null ? (
          <section aria-labelledby={folderId} className="flex flex-col gap-2">
            <details
              data-testid="m1-project-folder-disclosure"
              className="group flex flex-col gap-2"
            >
              <summary className={DISCLOSURE_SUMMARY_CLASS}>
                <ChevronRight
                  className="h-3 w-3 shrink-0 text-m1-ink-3 transition-transform duration-120 ease-m1-out group-open:rotate-90"
                  aria-hidden="true"
                  strokeWidth={1.75}
                />
                <h2 id={folderId} className={SECTION_LABEL_CLASS}>
                  Project folder
                </h2>
                <span className="text-m1-2xs leading-4 text-m1-ink-3">Not set</span>
              </summary>
              {folderCard}
            </details>
          </section>
        ) : (
          <Section id={folderId} label="Project folder">
            {folderCard}
          </Section>
        )}

        <Section id={chatsId} label="Threads">
          <div className={cn(CARD_CLASS, "flex flex-col gap-1")}>
            {visibleChats.length === 0 ? (
              <p className="px-2 text-m1-sm leading-5 text-m1-ink-2">
                No threads in this project yet.
              </p>
            ) : (
              visibleChats.map((conversation) => (
                <button
                  key={conversation.id}
                  type="button"
                  data-testid="m1-project-chat"
                  onClick={() => onOpenConversation(conversation.id)}
                  className={ROW_CLASS}
                >
                  <span className="min-w-0 flex-1 truncate">{conversation.title}</span>
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-m1-ink-3"
                    aria-hidden="true"
                    strokeWidth={1.75}
                  />
                </button>
              ))
            )}
            {conversations.length > PROJECT_CHATS_VISIBLE && !showAllChats ? (
              <div className="flex justify-end px-2">
                <M1Button
                  variant="ghost"
                  size="sm"
                  data-testid="m1-project-show-all-chats"
                  onClick={() => setShowAllChats(true)}
                >
                  Show all
                </M1Button>
              </div>
            ) : null}
          </div>
        </Section>

        {filesState === "idle" ? null : (
          <Section id={filesId} label="Files">
            <div
              data-testid="m1-project-files"
              className={cn(FILES_CARD_CLASS, "flex flex-col gap-1")}
            >
              <FilesBreadcrumb
                trail={filesTrail}
                onOpen={onFilesCrumb}
                onBack={onFilesBack}
                testId="m1-project-files-breadcrumb"
              />
              {filesState === "loading" ? (
                <p className="px-2 text-m1-sm leading-5 text-m1-ink-2">Reading the folder…</p>
              ) : files === null ? (
                <p
                  data-testid="m1-project-files-empty"
                  className="px-2 text-m1-sm leading-5 text-m1-ink-2"
                >
                  {filesTrail.length > 0
                    ? "That folder could not be read."
                    : "Files appear here after you run a thread in this project."}
                </p>
              ) : files.length === 0 ? (
                <p
                  data-testid="m1-project-files-empty"
                  className="px-2 text-m1-sm leading-5 text-m1-ink-2"
                >
                  {filesTrail.length > 0
                    ? "This folder is empty."
                    : "Files appear here after you run a thread in this project."}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {files.map((file) => (
                    <li
                      key={file.path}
                      data-testid="m1-project-file"
                      className="flex min-h-11 min-w-0 items-center gap-2 px-2 md:min-h-9"
                    >
                      <button
                        type="button"
                        onClick={() => (file.isDir ? onOpenFolder(file) : onPreviewFile(file))}
                        className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-9"
                      >
                        <FileTypeIcon name={file.name} isDir={file.isDir} />
                        <span
                          title={file.name}
                          className="min-w-0 flex-1 truncate text-m1-sm font-medium text-m1-ink-2"
                        >
                          {file.name}
                        </span>
                        {file.isDir ? null : (
                          <span className="w-10 shrink-0 text-right text-m1-2xs uppercase tracking-[0.06em] text-m1-ink-3">
                            {fileTypeInfo(file.name).label}
                          </span>
                        )}
                        <span className="m1-tabular w-16 shrink-0 text-right text-m1-xs leading-5 text-m1-ink-3">
                          {file.isDir ? "" : formatFileSize(file.size)}
                        </span>
                      </button>
                      <span className="hidden shrink-0 items-center md:flex">
                        <M1IconButton
                          aria-label={`Show ${file.name} in folder`}
                          title="Show in folder"
                          onClick={() => onRevealFile(file)}
                        >
                          <FolderOpen />
                        </M1IconButton>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Section>
        )}
      </div>
    </div>
  );
}
