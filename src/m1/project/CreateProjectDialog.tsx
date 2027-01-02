/**
 * The picker's create surface. A project is a name everywhere; a folder is a
 * desktop-only extra, because only the native shell can ask for one. The path
 * stays on this device, so this dialog reports it back rather than storing it.
 */

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Folder } from "lucide-react";
import { PROJECT_NAME_MAX_LENGTH } from "../evoluSchema";
import { M1Button } from "../ui/M1Button";
import { M1Sheet } from "../ui/M1Sheet";
import { projectNameFromFolder } from "./folderName";

export interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** True where the shell can open a native folder dialog. */
  canChooseFolder: boolean;
  /** Asks for a folder. Absent where no native dialog exists. */
  onPickFolder?: () => Promise<string | null>;
  /** When set, asks for an absolute folder path on this remote host instead. */
  remoteAlias?: string | null;
  /** When set, creates the project for that linked host without a folder. */
  remoteHostName?: string | null;
  /**
   * Creates the project and selects it for the draft. Resolves to a message to
   * show in the dialog, or null when it succeeded.
   */
  onCreate: (name: string, folder: string | null) => Promise<string | null>;
  /** The pill that opened the menu, which focus returns to when this closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function CreateProjectDialog({
  open,
  onOpenChange,
  canChooseFolder,
  onPickFolder,
  remoteAlias = null,
  remoteHostName = null,
  onCreate,
  returnFocusRef
}: CreateProjectDialogProps) {
  const [name, setName] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const [remotePath, setRemotePath] = useState("");
  const [pathTouched, setPathTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [creating, setCreating] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const errorId = `${fieldId}-error`;
  const pathHintId = `${fieldId}-path-hint`;

  // A fresh surface for each visit: a refused name should not be waiting the
  // next time the reader asks to create a project.
  useEffect(() => {
    if (!open) return;
    setName("");
    setFolder(null);
    setRemotePath("");
    setPathTouched(false);
    setError(null);
    setPicking(false);
    setCreating(false);
  }, [open]);

  const trimmed = name.trim();
  const busy = picking || creating;
  const localDesktop = remoteAlias === null && remoteHostName === null && canChooseFolder;
  const folderMissing = localDesktop && folder === null;

  function pathProblem(): string | null {
    const trimmedPath = remotePath.trim();
    if (trimmedPath === "") return "Enter the folder on the remote host.";
    if (!trimmedPath.startsWith("/")) return "Enter an absolute path, starting with /.";
    return null;
  }

  const remoteProblem = remoteAlias === null ? null : pathProblem();
  const pathError = remoteAlias !== null && pathTouched ? remoteProblem : null;
  const shownError = error ?? pathError;

  async function chooseFolder(): Promise<void> {
    if (onPickFolder === undefined || picking || creating) return;
    setError(null);
    setPicking(true);
    try {
      const chosen = await onPickFolder();
      if (chosen === null) return;
      setFolder(chosen);
      // The folder already names the project well enough; only fill a name the
      // reader has not written, so an explicit name always wins.
      setName((current) => (current.trim() === "" ? projectNameFromFolder(chosen) : current));
    } catch {
      setError("The folder chooser could not open.");
    } finally {
      setPicking(false);
    }
  }

  async function submit(): Promise<void> {
    if (trimmed === "" || busy || folderMissing) return;
    if (remoteAlias !== null) setPathTouched(true);
    if (remoteAlias !== null && remoteProblem !== null) return;
    setError(null);
    setCreating(true);
    try {
      const message = await onCreate(
        trimmed,
        remoteAlias !== null ? remotePath.trim() : remoteHostName !== null ? null : folder
      );
      if (message === null) {
        onOpenChange(false);
        return;
      }
      setError(message);
    } catch {
      setError("Couldn't create the project.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Create project"
      side="center"
      width={448}
      returnFocusRef={returnFocusRef}
      initialFocusRef={inputRef}
      testId="m1-create-project"
      footer={
        <div className="flex justify-end gap-2">
          <M1Button
            type="button"
            variant="secondary"
            disabled={creating}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </M1Button>
          <M1Button
            type="button"
            data-testid="m1-create-project-submit"
            disabled={trimmed === "" || busy || folderMissing}
            onClick={() => void submit()}
          >
            {creating ? "Creating…" : "Create project"}
          </M1Button>
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-2">
          <label htmlFor={`${fieldId}-name`} className="text-m1-xs font-medium text-m1-ink-2">
            Project name
          </label>
          <input
            ref={inputRef}
            id={`${fieldId}-name`}
            type="text"
            data-testid="m1-create-project-name"
            aria-describedby={shownError === null ? undefined : errorId}
            maxLength={PROJECT_NAME_MAX_LENGTH}
            value={name}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              void submit();
            }}
            className="m1-field-input h-11 w-full min-w-0 sm:h-10"
          />
        </div>

        {remoteAlias !== null ? (
          <div className="flex flex-col gap-2">
            <label htmlFor={`${fieldId}-path`} className="text-m1-xs font-medium text-m1-ink-2">
              Folder on {remoteAlias}
            </label>
            <input
              id={`${fieldId}-path`}
              type="text"
              data-testid="m1-create-project-remote-path"
              aria-describedby={shownError === null ? pathHintId : `${pathHintId} ${errorId}`}
              value={remotePath}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setRemotePath(event.target.value)}
              onBlur={() => setPathTouched(true)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                void submit();
              }}
              className="m1-field-input h-11 w-full min-w-0 sm:h-10"
            />
            <p id={pathHintId} className="text-m1-xs leading-5 text-m1-ink-3">
              Absolute path, like /home/you/work/project.
            </p>
          </div>
        ) : remoteHostName !== null ? (
          <p className="text-m1-xs leading-5 text-m1-ink-3">
            Starts on {remoteHostName} without a folder. Add one later from the thread.
          </p>
        ) : canChooseFolder ? (
          <div className="flex flex-col gap-2">
            <p className="text-m1-xs font-medium text-m1-ink-2">Folder</p>
            <button
              type="button"
              data-testid="m1-create-project-folder"
              disabled={picking || creating}
              onClick={() => void chooseFolder()}
              title={folder ?? undefined}
              className="m1-field-input m1-press flex h-11 w-full min-w-0 cursor-pointer items-center gap-2 text-left hover:bg-m1-surface-2 disabled:pointer-events-none disabled:cursor-default disabled:text-m1-disabled-ink sm:h-10"
            >
              <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate">
                {folder === null ? "Choose folder…" : projectNameFromFolder(folder)}
              </span>
              {folder === null ? null : (
                <span className="shrink-0 text-m1-xs leading-5 text-m1-ink-3">Change</span>
              )}
            </button>
          </div>
        ) : null}

        {shownError === null ? null : (
          <p
            id={errorId}
            role="alert"
            data-testid="m1-create-project-error"
            className="text-m1-sm leading-5 text-m1-danger"
          >
            {shownError}
          </p>
        )}
      </div>
    </M1Sheet>
  );
}
