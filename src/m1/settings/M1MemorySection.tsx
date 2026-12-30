/**
 * The Memory tab: one local switch, the memories Evolu holds shown as one
 * editable paragraph, and the control to clear them.
 *
 * Memory text lives only in Evolu. This section reads the list through the
 * repository hook and the on/off preference through the local storage module;
 * the only value it ever stores locally is that boolean. Failures are reported
 * in plain sentences without echoing memory text.
 */

import { useCallback, useState, useSyncExternalStore, type FormEvent } from "react";
import { cn } from "@/utils/utils";
import type { MemoryRepository } from "../evoluMemory";
import {
  formatMemoryParagraph,
  isSameMemoryParagraph,
  validateMemoryParagraph
} from "../memory/paragraph";
import {
  getMemoryEnabledSnapshot,
  subscribeMemoryEnabled,
  writeMemoryEnabled,
  type MemoryEnabledStorage
} from "../memory/memoryEnabled";
import { MEMORY_TEXT_MAX } from "../memory/types";
import { useEvoluMemory } from "../useEvolu";
import { M1Button } from "../ui/M1Button";
import { M1Textarea } from "../ui/M1Field";
import {
  Panel,
  SettingRow,
  dangerAction,
  rowHint,
  sectionNote,
  textAction
} from "./settingsChrome";

export interface M1MemorySectionProps {
  /** The live memory repository, or null where the runtime has none. */
  readonly repository: MemoryRepository | null;
  /** Test and story seam: where the local enabled flag is kept. */
  readonly storage?: MemoryEnabledStorage | null;
  /** Test and story seam: where preference changes are announced. */
  readonly root?: EventTarget | null;
}

const TOGGLE_LABEL_ID = "m1-settings-memory-toggle-label";
const TOGGLE_HINT_ID = "m1-settings-memory-toggle-hint";
const TOGGLE_STATUS_ID = "m1-settings-memory-toggle-status";
const EDIT_INPUT_ID = "m1-settings-memory-edit-input";

const DISABLED_ACTION = "disabled:text-m1-disabled-ink";

function refusalMessage(reason: "blank" | "too-long", hadMemories: boolean): string {
  if (reason === "blank") {
    return hadMemories
      ? "Enter at least one memory. To remove everything, use Clear all."
      : "Enter a memory first.";
  }
  return `Keep the memory paragraph to ${MEMORY_TEXT_MAX} characters.`;
}

export function M1MemorySection({ repository, storage, root }: M1MemorySectionProps) {
  const memoryState = useEvoluMemory(repository);
  const subscribe = useCallback(
    (listener: () => void) => subscribeMemoryEnabled(listener, storage, root),
    [storage, root]
  );
  const getSnapshot = useCallback(() => getMemoryEnabledSnapshot(storage), [storage]);
  const enabled = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [toggleFailed, setToggleFailed] = useState(false);

  const [editing, setEditing] = useState(false);
  const [paragraphDraft, setParagraphDraft] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [busy, setBusy] = useState(false);

  const ready = repository !== null && memoryState.status === "ready";
  const memories = memoryState.memories;
  const hasMemories = ready && memories.length > 0;
  const paragraph = formatMemoryParagraph(memories);

  function toggle(): void {
    if (writeMemoryEnabled(!enabled, storage, root)) {
      setToggleFailed(false);
    } else {
      setToggleFailed(true);
    }
  }

  function startEditing(): void {
    setEditing(true);
    setParagraphDraft(paragraph);
    setEditError(null);
    setActionError(null);
    setConfirmingClear(false);
  }

  function cancelEditing(): void {
    setEditing(false);
    setParagraphDraft("");
    setEditError(null);
  }

  async function handleSave(event: FormEvent): Promise<void> {
    event.preventDefault();
    const validated = validateMemoryParagraph(paragraphDraft);
    if (!validated.ok) {
      setEditError(refusalMessage(validated.reason, hasMemories));
      return;
    }
    if (repository === null || busy) return;

    if (isSameMemoryParagraph(memories, validated.text)) {
      cancelEditing();
      return;
    }

    setBusy(true);
    setEditError(null);
    setActionError(null);
    try {
      await repository.replaceProfile(validated.text);
      cancelEditing();
    } catch {
      cancelEditing();
      setActionError("Couldn't save your memories. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function handleClear(): Promise<void> {
    if (repository === null || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await repository.clear();
      cancelEditing();
      setConfirmingClear(false);
    } catch {
      setConfirmingClear(false);
      setActionError("Couldn't clear memories. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const editor = (
    <form
      className="flex flex-col gap-3"
      data-testid="m1-settings-memory-edit-form"
      onSubmit={(event) => void handleSave(event)}
    >
      <M1Textarea
        id={EDIT_INPUT_ID}
        data-testid="m1-settings-memory-edit-input"
        label="Edit memory paragraph"
        rows={5}
        value={paragraphDraft}
        error={editError ?? undefined}
        disabled={busy}
        onChange={(event) => {
          setParagraphDraft(event.target.value);
          setEditError(null);
        }}
      />
      <div className="flex flex-wrap items-center justify-end gap-3">
        <M1Button
          type="button"
          variant="secondary"
          size="md"
          data-testid="m1-settings-memory-edit-cancel"
          disabled={busy}
          onClick={cancelEditing}
        >
          Cancel
        </M1Button>
        <M1Button
          type="submit"
          variant="primary"
          size="md"
          data-testid="m1-settings-memory-edit-save"
          disabled={busy}
        >
          Save
        </M1Button>
      </div>
    </form>
  );

  return (
    <div className="flex flex-col gap-6" data-testid="m1-settings-memory-section">
      <Panel>
        <SettingRow
          label="Remember across threads"
          labelId={TOGGLE_LABEL_ID}
          hint={
            <span id={TOGGLE_HINT_ID}>
              {enabled
                ? "Your memory paragraph syncs encrypted with your account and is used as context in thread requests. The model may update it after a reply."
                : "Existing memories stay until you delete them, and none are used while this is off."}
            </span>
          }
        >
          <M1Button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-labelledby={TOGGLE_LABEL_ID}
            aria-describedby={TOGGLE_HINT_ID}
            data-testid="m1-settings-memory-toggle"
            variant={enabled ? "primary" : "secondary"}
            size="md"
            onClick={toggle}
          >
            {enabled ? "On" : "Off"}
          </M1Button>
        </SettingRow>
      </Panel>

      <p
        id={TOGGLE_STATUS_ID}
        aria-live="polite"
        data-testid="m1-settings-memory-toggle-status"
        className={rowHint}
      >
        {toggleFailed ? "Couldn't save this setting on this device." : ""}
      </p>

      <Panel>
        {repository === null ? (
          <p className={rowHint} data-testid="m1-settings-memory-unavailable">
            Memories aren&apos;t available in this version.
          </p>
        ) : memoryState.status === "loading" ? (
          <p className={rowHint} data-testid="m1-settings-memory-loading">
            Loading memories…
          </p>
        ) : memoryState.status === "error" ? (
          <p className={rowHint} data-testid="m1-settings-memory-error">
            {memoryState.error ?? "Couldn't load memories."}
          </p>
        ) : editing ? (
          editor
        ) : memories.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className={rowHint} data-testid="m1-settings-memory-empty">
              No memories yet.
            </p>
            <button
              type="button"
              data-testid="m1-settings-memory-edit"
              className={cn(textAction, DISABLED_ACTION)}
              disabled={busy}
              onClick={startEditing}
            >
              Add memory
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p
              data-testid="m1-settings-memory-paragraph"
              className="break-words text-m1-body leading-6 text-m1-ink"
            >
              {paragraph}
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="m1-settings-memory-edit"
                className={cn(textAction, DISABLED_ACTION)}
                disabled={busy}
                onClick={startEditing}
              >
                Edit
              </button>
            </div>
          </div>
        )}
      </Panel>

      <Panel>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <p className={sectionNote}>
            Deleting a memory removes it from your synced devices. Like a deleted chat, an encrypted
            copy can remain in sync history.
          </p>
          {hasMemories && !editing ? (
            confirmingClear ? (
              <div
                role="group"
                aria-label="Clear all memories"
                className="flex shrink-0 flex-wrap items-center gap-3"
              >
                <button
                  type="button"
                  data-testid="m1-settings-memory-clear-cancel"
                  className={textAction}
                  disabled={busy}
                  onClick={() => setConfirmingClear(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-testid="m1-settings-memory-clear-confirm"
                  className={cn(dangerAction, DISABLED_ACTION)}
                  disabled={busy}
                  onClick={() => void handleClear()}
                >
                  Confirm clear
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="m1-settings-memory-clear"
                className={cn(dangerAction, "shrink-0")}
                disabled={busy}
                onClick={() => setConfirmingClear(true)}
              >
                Clear all
              </button>
            )
          ) : null}
        </div>
      </Panel>

      {actionError === null ? null : (
        <p aria-live="polite" data-testid="m1-settings-memory-action-error" className={rowHint}>
          {actionError}
        </p>
      )}
    </div>
  );
}
