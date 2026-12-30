import { useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { cn } from "@/utils/utils";
import { useM1Copy } from "../chat/useM1Copy";
import { M1Button } from "../ui/M1Button";
import { M1Field } from "../ui/M1Field";
import { M1Sheet } from "../ui/M1Sheet";
import { sectionNote, textAction } from "../settings/settingsChrome";
import { ConnectorMark } from "./ConnectorMark";
import {
  API_KEY_REFUSAL,
  type ConnectorCatalogEntry,
  type ConnectorFailure,
  type ConnectorStatus,
  type ConnectorsPort
} from "./useConnectors";

/** The host the browser visits, written as text; never the full URL. */
function authorizeHost(url: string): string | null {
  try {
    const host = new URL(url).hostname;
    return host === "" ? null : host;
  } catch {
    return null;
  }
}

/** `Workspace pages, databases, and search.` → `workspace pages, …`. */
function lowerFirst(sentence: string): string {
  return sentence.charAt(0).toLowerCase() + sentence.slice(1);
}

/**
 * The one read sentence the consent opens with. The catalog summary is already
 * a factual list of what the service holds, so it becomes the sentence without
 * a second invented claim.
 */
function consentRead(entry: ConnectorCatalogEntry): string {
  return `The agent can use ${entry.name} for ${lowerFirst(entry.summary)}`;
}

/** Where the sign-in happens, named once, in the same line. */
function signInPlace(entry: ConnectorCatalogEntry): string {
  return `Sign-in happens in your browser on ${entry.name}'s site.`;
}

const TRUST_COPY =
  "Cottage signs in from this device. Your sign-in is saved here and never sent to Cottage.";

type View =
  | {
      readonly kind: "consent";
      readonly entry: ConnectorCatalogEntry;
      readonly error: string | null;
    }
  | {
      readonly kind: "waiting";
      readonly entry: ConnectorCatalogEntry;
      readonly attemptId: string;
      readonly authorizeUrl: string;
      /** Whether the native shell handed the address to the system browser. */
      readonly opened: boolean;
      /** A callback failure: the attempt can no longer make progress. */
      readonly terminal: boolean;
      readonly error: string | null;
    }
  | {
      readonly kind: "token";
      readonly entry: ConnectorCatalogEntry;
      readonly error: string | null;
    };

export interface ConnectSheetProps {
  open: boolean;
  /** The tile that was chosen. Null while the sheet is closed. */
  entry: ConnectorCatalogEntry | null;
  onOpenChange: (open: boolean) => void;
  begin: ConnectorsPort["begin"];
  cancel: ConnectorsPort["cancel"];
  apiKey: ConnectorsPort["apiKey"];
  reopen: ConnectorsPort["reopen"];
  onConnected: (status: ConnectorStatus) => void;
  /** A callback for one attempt that could not complete. */
  callbackFailure?: { readonly attemptId: string; readonly failure: ConnectorFailure } | null;
  /** True once the callback reached the app, so the attempt cannot be cancelled. */
  callbackDispatched?: boolean;
  /** Tells the page which attempt this sheet is waiting on. */
  onAttemptChange?: (attemptId: string | null) => void;
}

/**
 * The connect sheet for the tile that was chosen. Consent, wait, and result:
 * the provider is named with its mark, the body says what the agent may reach
 * and where the sign-in happens, and Cancel is present for the whole wait.
 */
export function ConnectSheet({
  open,
  entry,
  onOpenChange,
  begin,
  cancel,
  apiKey,
  reopen,
  onConnected,
  callbackFailure = null,
  callbackDispatched = false,
  onAttemptChange
}: ConnectSheetProps) {
  const [view, setView] = useState<View | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const { state: copyState, copy } = useM1Copy();

  // The sheet opens on the chosen provider's first step. A tile with an API key
  // asks for the token instead of starting a browser round trip.
  useEffect(() => {
    if (!open || entry === null) return;
    setToken("");
    setBusy(false);
    setView(
      entry.auth === "apiKey"
        ? { kind: "token", entry, error: null }
        : { kind: "consent", entry, error: null }
    );
  }, [entry, open]);

  // The Continue control is gone once the wait starts, so focus moves to the
  // sheet's close control: the Tab trap must keep reaching the dialog.
  useEffect(() => {
    if (view?.kind === "waiting") closeButtonRef.current?.focus();
  }, [view?.kind]);

  const waitingAttemptId = view?.kind === "waiting" ? view.attemptId : null;

  useEffect(() => {
    onAttemptChange?.(waitingAttemptId);
  }, [onAttemptChange, waitingAttemptId]);

  // A failed callback belongs to the attempt it names. Another attempt's
  // failure must not paint an error on the sheet that is now showing.
  useEffect(() => {
    if (callbackFailure === null) return;
    const { attemptId, failure } = callbackFailure;
    setView((current) => {
      if (current === null || current.kind !== "waiting" || current.attemptId !== attemptId) {
        return current;
      }
      if (current.error === failure.error) return current;
      return { ...current, error: failure.error, terminal: true };
    });
  }, [callbackFailure]);

  const title = "Connect an app";
  const waitingHost = view?.kind === "waiting" ? authorizeHost(view.authorizeUrl) : null;

  function close(): void {
    // Once the callback is dispatched the attempt is already consumed, so a
    // cancel would be a no-op. Closing then leaves the exchange to finish.
    if (view?.kind === "waiting" && !callbackDispatched) void cancel(view.attemptId);
    onOpenChange(false);
  }

  async function continueOAuth(current: ConnectorCatalogEntry): Promise<void> {
    if (busy) return;
    setBusy(true);
    const result = await begin(current.id);
    setBusy(false);
    if (!result.ok) {
      setView({ kind: "consent", entry: current, error: result.error });
      return;
    }

    // The native command already handed the URL to the browser. Its `opened`
    // answer is the only claim this sheet may make about what happened.
    setView({
      kind: "waiting",
      entry: current,
      attemptId: result.value.attemptId,
      authorizeUrl: result.value.authorizeUrl,
      opened: result.value.opened,
      terminal: false,
      error: null
    });
  }

  async function reopenAttempt(attemptId: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    const result = await reopen(attemptId);
    setBusy(false);

    if (
      !result.ok &&
      (result.kind === "expired" || result.kind === "used" || result.kind === "failed")
    ) {
      // The attempt cannot complete again: expired, or already consumed by a
      // callback. Drop the listener and return to consent, where Continue
      // starts a fresh attempt.
      void cancel(attemptId);
      setView((current) =>
        current !== null && current.kind === "waiting"
          ? { kind: "consent", entry: current.entry, error: result.error }
          : current
      );
      return;
    }

    setView((current) => {
      if (current === null || current.kind !== "waiting") return current;
      // The status line already says the browser did not open; repeating it in
      // an alert would say the same thing twice.
      if (!result.ok && result.kind === "browser") {
        return { ...current, opened: false, error: null };
      }
      return result.ok
        ? { ...current, opened: true, error: null }
        : { ...current, error: result.error };
    });
  }

  async function cancelAttempt(attemptId: string): Promise<void> {
    const result = await cancel(attemptId);
    if (!result.ok) {
      setView((current) =>
        current !== null && current.kind === "waiting"
          ? { ...current, error: result.error }
          : current
      );
      return;
    }
    onOpenChange(false);
  }

  async function submitToken(current: ConnectorCatalogEntry): Promise<void> {
    if (busy) return;
    setBusy(true);
    const result = await apiKey(current.id, token);
    setBusy(false);
    if (!result.ok) {
      setView({ kind: "token", entry: current, error: result.error });
      return;
    }
    onConnected(result.value);
    onOpenChange(false);
  }

  return (
    <M1Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        else onOpenChange(next);
      }}
      title={title}
      side="center"
      width={560}
      noShadow
      testId="m1-connector-sheet"
      closeButtonRef={closeButtonRef}
      describedBy={view?.kind === "waiting" ? "m1-connector-wait-status" : undefined}
    >
      {view?.kind === "consent" ? (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-4">
            <div className="flex min-w-0 items-center gap-2">
              <ConnectorMark id={view.entry.id} name={view.entry.name} />
              <h3
                data-testid="m1-connector-consent-name"
                className="min-w-0 truncate text-m1-title font-semibold text-m1-ink"
              >
                {view.entry.name}
              </h3>
            </div>
            <p className="text-m1-body font-normal leading-6 text-m1-ink">
              {consentRead(view.entry)}
            </p>
            <p className={sectionNote}>{signInPlace(view.entry)}</p>
            <p className={sectionNote}>{TRUST_COPY}</p>
          </div>

          {view.error === null ? null : (
            <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
              {view.error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3">
            <M1Button
              type="button"
              variant="secondary"
              size="md"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </M1Button>
            <M1Button
              type="button"
              variant="primary"
              size="md"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void continueOAuth(view.entry)}
            >
              Continue
            </M1Button>
          </div>
        </div>
      ) : null}

      {view?.kind === "waiting" ? (
        <div className="flex flex-col gap-6">
          <div data-testid="m1-connector-waiting" className="flex flex-col gap-4">
            <div data-testid="m1-connector-waiting-status" className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className="flex h-6 w-3.5 shrink-0 items-center justify-center"
              >
                {/* Spin while the browser hand-off is genuinely in flight: it
                    opened and no terminal callback failure has arrived. */}
                {view.opened && !view.terminal ? (
                  <Loader2
                    className="h-3.5 w-3.5 text-m1-ink-3 motion-safe:animate-spin"
                    strokeWidth={1.5}
                  />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-m1-ink-3" strokeWidth={1.5} />
                )}
              </span>
              <div className="flex flex-col gap-1">
                <p
                  id="m1-connector-wait-status"
                  className="text-m1-body font-normal leading-6 text-m1-ink"
                >
                  {view.opened
                    ? "The sign-in page should be open in your browser."
                    : "The browser did not open."}
                </p>
                <p className={sectionNote}>
                  {view.opened
                    ? `Finish signing in at ${waitingHost ?? "the sign-in page"}.`
                    : `Open ${waitingHost ?? "the sign-in page"} to finish signing in.`}
                </p>
              </div>
            </div>

            <details className="flex flex-col gap-1">
              <summary className={cn(textAction, "cursor-pointer")}>Show the sign-in link</summary>
              <p
                data-testid="m1-connector-authorize-url"
                className={cn(sectionNote, "select-all break-all")}
              >
                {view.authorizeUrl}
              </p>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  className={textAction}
                  onClick={() => void copy(view.authorizeUrl)}
                >
                  {copyState === "copied" ? "Copied" : "Copy link"}
                </button>
                {copyState === "error" ? (
                  <p role="alert" className="text-m1-xs leading-5 text-m1-danger">
                    Could not copy. Select the link instead.
                  </p>
                ) : null}
              </div>
            </details>

            <p className={sectionNote}>{TRUST_COPY}</p>
          </div>

          {view.error === null ? null : (
            <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
              {view.error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3">
            <M1Button
              type="button"
              variant="secondary"
              size="md"
              disabled={busy}
              aria-busy={busy || undefined}
              data-testid="m1-connector-open-again"
              onClick={() => void reopenAttempt(view.attemptId)}
            >
              Open again
            </M1Button>
            <M1Button
              type="button"
              variant="secondary"
              size="md"
              disabled={callbackDispatched}
              aria-busy={callbackDispatched || undefined}
              data-testid="m1-connector-cancel"
              onClick={() => void cancelAttempt(view.attemptId)}
            >
              Cancel
            </M1Button>
          </div>
        </div>
      ) : null}

      {view?.kind === "token" ? (
        <div className="flex flex-col gap-6">
          <p className="text-m1-body font-normal leading-6 text-m1-ink-2">
            Paste a GitHub key that can only read the repositories you pick. Cottage keeps it in
            this device's secure storage.
          </p>

          <M1Field
            label={`${view.entry.name} token`}
            size="md"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            hint="A read-only key is enough. Cottage never asks for your password."
            data-testid="m1-connector-token"
            onChange={(event) => {
              setToken(event.target.value);
              setView({ kind: "token", entry: view.entry, error: null });
            }}
          />

          {view.error === null ? null : (
            <p
              role="alert"
              data-testid="m1-connector-token-error"
              className="text-m1-sm leading-5 text-m1-danger"
            >
              {view.error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3">
            <M1Button
              type="button"
              variant="secondary"
              size="md"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </M1Button>
            <M1Button
              type="button"
              variant="primary"
              size="md"
              disabled={busy || token.trim() === ""}
              aria-busy={busy}
              onClick={() => void submitToken(view.entry)}
            >
              Connect
            </M1Button>
          </div>
        </div>
      ) : null}
    </M1Sheet>
  );
}

/** Kept beside the sheet so a copy change cannot leave a stale test string. */
export const API_KEY_REFUSAL_COPY = API_KEY_REFUSAL;
