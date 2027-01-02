import { useEffect, useRef, useState, type RefObject } from "react";
import { ArrowLeft, ChevronRight, Download } from "lucide-react";
import type { FileSaveOutcome } from "@/ports/file";
import { M1Sheet } from "../ui/M1Sheet";
import { useIsCompactLayout } from "../useIsCompactLayout";
import { commandShortcutLabel } from "./useM1CommandShortcut";
import {
  APP_LICENSE,
  APP_NAME,
  APP_VERSION,
  LEGAL_DOCS,
  legalDoc,
  legalSaveNotice,
  type LegalDocId
} from "../legal/legalDocs";

export interface M1HelpSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Closes this sheet and opens the trust dialog. */
  onOpenSecurity: () => void;
  /** Closes this sheet and opens the feedback sheet. */
  onSendFeedback?: () => void;
  /** Saves a bundled legal document through the realm's file port. */
  save?: (file: {
    readonly fileName: string;
    readonly mime: string;
    readonly parts: readonly string[];
  }) => Promise<FileSaveOutcome>;
  /** The account trigger or the header menu button, depending on the layout. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

const textAction =
  "m1-press relative inline-flex min-h-8 w-fit items-center gap-1 rounded-m1-xs px-1 text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

const docRow =
  "m1-press flex min-h-9 w-full items-center justify-between gap-3 rounded-m1-xs px-2 py-1 text-left text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-surface hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="rounded-m1-xs bg-m1-surface px-1 text-m1-2xs font-medium leading-4 text-m1-ink-2">
      {children}
    </kbd>
  );
}

function ShortcutRow({ label, keys }: { label: string; keys: readonly string[] }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-4">
      <dt className="text-m1-sm leading-5 text-m1-ink-2">{label}</dt>
      <dd className="flex shrink-0 items-center gap-1">
        {keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
      </dd>
    </div>
  );
}

/**
 * Help is a reference, not a settings page: shortcuts, the safety model in one
 * paragraph, and the one build fact that answers "what am I talking to". The
 * security row hands the reader to the surface that owns verification rather
 * than restating its state here. The About section lists the bundled legal and
 * provenance documents; each opens in place and can be saved through the
 * realm's file port.
 *
 * A fresh open remounts the session, so the sheet always starts on the
 * reference view without rendering the last document for a frame.
 */
export function M1HelpSheet(props: M1HelpSheetProps) {
  const { open } = props;
  const [wasOpen, setWasOpen] = useState(open);
  const [session, setSession] = useState(0);

  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSession((current) => current + 1);
  }

  return <M1HelpSheetSession key={session} {...props} />;
}

function M1HelpSheetSession({
  open,
  onOpenChange,
  onOpenSecurity,
  onSendFeedback,
  save,
  returnFocusRef
}: M1HelpSheetProps) {
  const compact = useIsCompactLayout();
  const [activeDocId, setActiveDocId] = useState<LegalDocId | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const activeDoc = activeDocId === null ? null : legalDoc(activeDocId);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const legalRowRefs = useRef<Partial<Record<LegalDocId, HTMLButtonElement | null>>>({});
  const openedDocRef = useRef<LegalDocId | null>(null);
  const lastActiveDocRef = useRef<LegalDocId | null>(null);
  const saveRequestRef = useRef(0);

  // The view swap removes the focused control, so focus moves to the new
  // control in the same dialog. Returning to the list restores the row that
  // opened the document (or the sheet's close control if that row is gone):
  // Escape and the Tab trap live on the overlay and stop firing if focus falls
  // through to the page behind the modal.
  useEffect(() => {
    if (lastActiveDocRef.current === activeDocId) return;
    const previous = lastActiveDocRef.current;
    lastActiveDocRef.current = activeDocId;
    if (!open) return;
    if (activeDocId !== null) {
      backButtonRef.current?.focus();
    } else if (previous !== null) {
      const origin = openedDocRef.current;
      const row = origin === null ? null : (legalRowRefs.current[origin] ?? null);
      (row ?? closeButtonRef.current)?.focus();
      openedDocRef.current = null;
    }
  }, [activeDocId, open]);

  // A save that finishes after the sheet unmounts must not touch state.
  useEffect(
    () => () => {
      saveRequestRef.current += 1;
    },
    []
  );

  /** Drop any in-flight save result so it cannot paint on the next view. */
  function invalidateSave(): void {
    saveRequestRef.current += 1;
    setSaving(false);
    setDownloadNotice(null);
  }

  function openDoc(id: LegalDocId): void {
    invalidateSave();
    openedDocRef.current = id;
    setActiveDocId(id);
  }

  function backToHelp(): void {
    invalidateSave();
    setActiveDocId(null);
  }

  async function download(docId: LegalDocId): Promise<void> {
    if (save === undefined || saving) return;
    const request = ++saveRequestRef.current;
    const doc = legalDoc(docId);
    setSaving(true);
    setDownloadNotice(null);
    try {
      const outcome = await save({ fileName: doc.fileName, mime: doc.mime, parts: [doc.text] });
      if (saveRequestRef.current !== request) return;
      setDownloadNotice(legalSaveNotice(outcome, doc.fileName));
    } catch {
      if (saveRequestRef.current !== request) return;
      setDownloadNotice("Couldn't save the file. Try again.");
    } finally {
      if (saveRequestRef.current === request) setSaving(false);
    }
  }

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={activeDoc === null ? "Help & about" : activeDoc.title}
      description={
        activeDoc === null
          ? "Keyboard shortcuts and privacy."
          : `${activeDoc.fileName} · ${APP_NAME} ${APP_VERSION}`
      }
      side={compact ? "bottom" : "center"}
      width={compact ? undefined : 520}
      closeButtonRef={closeButtonRef}
      testId="m1-help-sheet"
      returnFocusRef={returnFocusRef}
    >
      {activeDoc === null ? (
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-2">
            <h3 className="text-m1-sm font-semibold text-m1-ink">Keyboard shortcuts</h3>
            <dl className="flex flex-col gap-1 rounded-m1-md border border-m1-line bg-m1-surface-2 p-3">
              <ShortcutRow label="Command menu" keys={[commandShortcutLabel()]} />
              <ShortcutRow label="Send a message" keys={["Enter"]} />
              <ShortcutRow label="New line" keys={["Shift", "Enter"]} />
              <ShortcutRow label="Stop a reply or close a menu or sheet" keys={["Esc"]} />
            </dl>
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="text-m1-sm font-semibold text-m1-ink">Security &amp; privacy</h3>
            <p className="text-m1-sm leading-5 text-m1-ink-2">
              Before sending, Cottage checks it&apos;s talking to the real service. Your threads are
              encrypted and kept with your account.
            </p>
            <button
              type="button"
              data-testid="m1-help-security"
              onClick={() => {
                onOpenChange(false);
                onOpenSecurity();
              }}
              className={textAction}
            >
              Security details
              <ChevronRight className="h-3 w-3" aria-hidden="true" strokeWidth={1.75} />
            </button>
          </section>

          {onSendFeedback === undefined ? null : (
            <section className="flex flex-col gap-2">
              <h3 className="text-m1-sm font-semibold text-m1-ink">Feedback</h3>
              <p className="text-m1-sm leading-5 text-m1-ink-2">
                Report a bug or ask for a feature or app.
              </p>
              <button
                type="button"
                data-testid="m1-help-feedback"
                onClick={() => {
                  onOpenChange(false);
                  onSendFeedback();
                }}
                className={textAction}
              >
                Send feedback
                <ChevronRight className="h-3 w-3" aria-hidden="true" strokeWidth={1.75} />
              </button>
            </section>
          )}

          <section className="flex flex-col gap-2">
            <h3 className="text-m1-sm font-semibold text-m1-ink">About</h3>
            <p className="text-m1-sm leading-5 text-m1-ink-2">
              {`${APP_NAME} ${APP_VERSION} · ${APP_LICENSE} License`}
            </p>
            <p className="text-m1-xs leading-5 text-m1-ink-3">
              Replies come from Cottage&apos;s service. Your plan isn&apos;t stored on this device.
            </p>
            <div
              role="group"
              aria-label="Legal and provenance"
              data-testid="m1-help-legal"
              className="flex flex-col rounded-m1-md border border-m1-line bg-m1-surface-2 p-1"
            >
              {LEGAL_DOCS.map((doc) => (
                <button
                  key={doc.id}
                  ref={(node) => {
                    legalRowRefs.current[doc.id] = node;
                  }}
                  type="button"
                  data-testid={`m1-help-legal-${doc.id}`}
                  onClick={() => openDoc(doc.id)}
                  className={docRow}
                >
                  <span className="min-w-0 truncate">{doc.title}</span>
                  <ChevronRight
                    className="h-3 w-3 shrink-0 text-m1-ink-3"
                    aria-hidden="true"
                    strokeWidth={1.75}
                  />
                </button>
              ))}
            </div>
          </section>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              ref={backButtonRef}
              type="button"
              data-testid="m1-help-legal-back"
              onClick={backToHelp}
              className={textAction}
            >
              <ArrowLeft className="h-3 w-3" aria-hidden="true" strokeWidth={1.75} />
              Back
            </button>
            {save === undefined ? null : (
              <button
                type="button"
                data-testid="m1-help-legal-save"
                aria-busy={saving}
                disabled={saving}
                onClick={() => void download(activeDoc.id)}
                className={textAction}
              >
                <Download className="h-3 w-3" aria-hidden="true" strokeWidth={1.75} />
                Save {activeDoc.fileName}
              </button>
            )}
          </div>
          {downloadNotice === null ? null : (
            <p
              role="status"
              data-testid="m1-help-legal-notice"
              className="text-m1-xs leading-5 text-m1-ink-2"
            >
              {downloadNotice}
            </p>
          )}
          <pre
            data-testid="m1-help-legal-text"
            className="max-h-[60vh] min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-m1-md border border-m1-line bg-m1-surface-2 p-3 font-sans text-m1-xs leading-5 text-m1-ink-2 select-text"
          >
            {activeDoc.text}
          </pre>
        </div>
      )}
    </M1Sheet>
  );
}
