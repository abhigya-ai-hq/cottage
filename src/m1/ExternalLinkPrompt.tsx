/**
 * The M1 confirmation for a link written by the model.
 *
 * A reply can contain any address the model chose. A click in a reply opens
 * this question, never the link: a transcript is untrusted input, so the one
 * surface that renders it owns the hand-off. A renderer with no provider opens
 * nothing at all.
 *
 * The question names the exact host and shows the whole address, because both
 * matter and they are not the same fact: `https://cottage.ai@evil.test/` reads
 * as one thing and goes to another, and a host is only "exact" if it is the
 * ASCII form the browser will dial.
 *
 * Opening requires the second, deliberate press. Escape, the scrim and the
 * close control all cancel; nothing on this path opens a link on one click. If
 * the browser blocks the popup, the address stays on screen and a status line
 * says so.
 */

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  EXTERNAL_LINK_COPY,
  EXTERNAL_LINK_NO_HOST_COPY,
  ExternalLinkContext,
  externalLinkHost,
  type ExternalLinkHandler
} from "@/utils/externalLink";
import { openExternalUrl } from "@/utils/openUrl";
import { M1Button } from "./ui/M1Button";
import { M1Sheet } from "./ui/M1Sheet";

export interface ExternalLinkDialogProps {
  /** The address being confirmed, or null while the question is closed. */
  url: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  /** Set when the last attempt could not be handed off; the question stays open. */
  status?: string | null;
}

export function ExternalLinkDialog({
  url,
  onOpenChange,
  onConfirm,
  status = null
}: ExternalLinkDialogProps) {
  // The sheet plays an exit after `open` goes false. Holding the last address
  // keeps the panel's own content on screen for that step instead of fading out
  // an empty dialog.
  const [shown, setShown] = useState<string | null>(url);
  useEffect(() => {
    if (url !== null) setShown(url);
  }, [url]);

  const destinationId = useId();
  const host = shown === null ? null : externalLinkHost(shown);

  return (
    <M1Sheet
      open={url !== null}
      onOpenChange={onOpenChange}
      side="center"
      width={520}
      title={EXTERNAL_LINK_COPY.title}
      describedBy={destinationId}
      testId="m1-external-link"
      footer={
        <div className="flex items-center justify-end gap-3">
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            data-testid="m1-external-link-cancel"
            onClick={() => onOpenChange(false)}
          >
            {EXTERNAL_LINK_COPY.cancel}
          </M1Button>
          <M1Button type="button" size="md" data-testid="m1-external-link-open" onClick={onConfirm}>
            {EXTERNAL_LINK_COPY.confirm}
          </M1Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <p
          id={destinationId}
          data-testid="m1-external-link-destination"
          className="text-m1-body text-m1-ink-2"
        >
          {host === null ? (
            EXTERNAL_LINK_NO_HOST_COPY
          ) : (
            <>
              This link goes to <span className="font-medium text-m1-ink">{host}</span>. It opens in
              your browser, outside this conversation.
            </>
          )}
        </p>

        <div className="flex flex-col gap-2">
          <p className="m1-mono text-m1-2xs uppercase text-m1-ink-3">
            {EXTERNAL_LINK_COPY.addressLabel}
          </p>
          <p
            data-testid="m1-external-link-address"
            className="m1-scroll m1-mono max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-m1-md border border-m1-line bg-m1-surface-2 px-3 py-2 text-m1-xs text-m1-ink"
          >
            {shown ?? ""}
          </p>
        </div>

        {/* The live region exists before the failure so the sentence is an
            update to it, not a new node a screen reader might skip. */}
        <p
          role="status"
          data-testid="m1-external-link-status"
          className={status === null ? "sr-only" : "text-m1-sm text-m1-warning"}
        >
          {status ?? ""}
        </p>
      </div>
    </M1Sheet>
  );
}

/**
 * Mounts the question for a tree that renders model-authored links, and asks it
 * before anything opens.
 *
 * A second request while the question is open is ignored rather than queued,
 * its trigger included: a double click must not leave a second address waiting
 * behind the first, and cancelling must return focus to the link the reader is
 * answering, not the one they clicked past it.
 */
export function ExternalLinkPrompt({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // The ref is what the handlers read: it updates in the same tick as the
  // request, before React has rendered the next question.
  const pendingRef = useRef<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  // Invalidates a hand-off that finishes after the reader cancelled or asked
  // about something else. Only the question that made the request may close.
  const attemptRef = useRef(0);

  const request = useCallback<ExternalLinkHandler>((url, trigger) => {
    if (pendingRef.current !== null) return;
    attemptRef.current += 1;
    pendingRef.current = url;
    triggerRef.current = trigger;
    setStatus(null);
    setPending(url);
  }, []);

  const close = useCallback(() => {
    attemptRef.current += 1;
    pendingRef.current = null;
    setStatus(null);
    setPending(null);
  }, []);

  const confirm = useCallback(() => {
    const url = pendingRef.current;
    if (url === null) return;
    const attempt = (attemptRef.current += 1);
    // Called from the press itself, not from an effect: a browser only allows
    // the popup while the user gesture is live.
    setStatus(null);
    void openExternalUrl(url).then((opened) => {
      if (attemptRef.current !== attempt) return;
      if (opened) {
        pendingRef.current = null;
        setPending(null);
        return;
      }
      // The address and the question stay: a blocked popup must not take away
      // the one thing the reader can still act on.
      setStatus(EXTERNAL_LINK_COPY.blocked);
    });
  }, []);

  // The reader was somewhere in the transcript. M1Sheet restores whatever had
  // focus when it opened, which a pointer click leaves on the body, so the link
  // that was pressed takes focus back once the question closes.
  useEffect(() => {
    if (pending !== null) return;
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger !== null && trigger.isConnected) trigger.focus();
  }, [pending]);

  return (
    <ExternalLinkContext.Provider value={request}>
      {children}
      <ExternalLinkDialog
        url={pending}
        status={status}
        onOpenChange={(open) => !open && close()}
        onConfirm={confirm}
      />
    </ExternalLinkContext.Provider>
  );
}
