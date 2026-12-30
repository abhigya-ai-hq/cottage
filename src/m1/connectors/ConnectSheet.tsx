import { useEffect, useRef, useState } from "react";
import { AlertCircle, ExternalLink, Loader2 } from "lucide-react";
import { openExternalUrl } from "@/utils/openUrl";
import { cn } from "@/utils/utils";
import { useM1Copy } from "../chat/useM1Copy";
import { M1Button } from "../ui/M1Button";
import { M1Field } from "../ui/M1Field";
import { M1Sheet } from "../ui/M1Sheet";
import { sectionNote, textAction } from "../settings/settingsChrome";
import { ConnectorMark } from "./ConnectorMark";
import {
  API_KEY_REFUSAL,
  connectorFailureFor,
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

/** The same sentence the native refusal writes, used when a setup field is empty. */
const APP_CREDENTIALS_COPY = connectorFailureFor("appCredentials").error;

/** One factual requirement sentence per provider that has a precondition. */
const REQUIREMENT_NOTES: Readonly<Record<string, string>> = {
  microsoft_teams:
    "Microsoft Teams needs a work or school account, and some permissions also need an administrator's consent.",
  google_meet:
    "Recording and transcript features need a Google Workspace edition or add-on that includes them.",
  loom: "Loom signs in with Atlassian and needs a Loom workspace linked to an Atlassian site.",
  google_cloud:
    "Enable the Cloud APIs and MCP servers you use in your Google Cloud project before connecting.",
  zoom: "Some Zoom actions need a paid plan or license.",
  slack: "Slack connects as a workspace app, and a workspace admin may need to approve it."
};

const SLACK_SETUP_URL = "https://api.slack.com/apps";
const ZOOM_SETUP_URL = "https://marketplace.zoom.us/develop/create";

/** An official setup page: selectable, copyable as text, and opens externally. */
function GuideLink({ url }: { readonly url: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault();
        void openExternalUrl(url);
      }}
      className="inline-flex min-w-0 items-center gap-1 rounded-m1-xs font-medium text-m1-signal-text underline underline-offset-[3px] transition-colors duration-120 ease-m1-out hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
    >
      <span className="select-all break-all">{url}</span>
      <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={1.75} />
    </a>
  );
}

type View =
  | {
      readonly kind: "setup";
      readonly entry: ConnectorCatalogEntry;
      readonly error: string | null;
    }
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
  const [appClientId, setAppClientId] = useState("");
  const [appClientSecret, setAppClientSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const { state: copyState, copy } = useM1Copy();

  // The sheet opens on the chosen provider's first step. A tile with an API key
  // asks for the token instead of starting a browser round trip; a provider
  // with a user-supplied OAuth app starts with its setup guide.
  useEffect(() => {
    if (!open || entry === null) return;
    setToken("");
    setAppClientId("");
    setAppClientSecret("");
    setBusy(false);
    setView(
      entry.auth === "apiKey"
        ? { kind: "token", entry, error: null }
        : entry.setup !== null
          ? { kind: "setup", entry, error: null }
          : { kind: "consent", entry, error: null }
    );
  }, [entry, open]);

  // Leaving the sheet drops the app secret from component state at once.
  useEffect(() => {
    if (open && entry !== null) return;
    setAppClientId("");
    setAppClientSecret("");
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

  function clearAppCredentials(): void {
    setAppClientId("");
    setAppClientSecret("");
  }

  function close(): void {
    // Once the callback is dispatched the attempt is already consumed, so a
    // cancel would be a no-op. Closing then leaves the exchange to finish.
    if (view?.kind === "waiting" && !callbackDispatched) void cancel(view.attemptId);
    clearAppCredentials();
    onOpenChange(false);
  }

  function continueSetup(current: ConnectorCatalogEntry): void {
    const clientId = appClientId.trim();
    const clientSecret = appClientSecret.trim();
    if (clientId === "" || clientSecret === "") {
      setView({ kind: "setup", entry: current, error: APP_CREDENTIALS_COPY });
      return;
    }
    setAppClientId(clientId);
    setAppClientSecret(clientSecret);
    setView({ kind: "consent", entry: current, error: null });
  }

  async function continueOAuth(current: ConnectorCatalogEntry): Promise<void> {
    if (busy) return;
    setBusy(true);
    // Only a provider with a setup step receives app credentials. They stay in
    // component state and are handed to the native command for this attempt.
    const app =
      current.setup === null
        ? undefined
        : { clientId: appClientId.trim(), clientSecret: appClientSecret.trim() };
    const result = await begin(current.id, app);
    setBusy(false);
    if (!result.ok) {
      if (result.kind === "appCredentials" && current.setup !== null) {
        setView({ kind: "setup", entry: current, error: result.error });
      } else {
        setView({ kind: "consent", entry: current, error: result.error });
      }
      return;
    }

    // The attempt holds what it needs; the secret leaves component state.
    if (current.setup !== null) clearAppCredentials();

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
    close();
  }

  const setup = view?.kind === "setup" ? view.entry.setup : null;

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
      {view?.kind === "setup" && setup !== null ? (
        <div data-testid="m1-connector-setup" className="flex flex-col gap-6">
          <div className="flex flex-col gap-4">
            <div className="flex min-w-0 items-center gap-2">
              <ConnectorMark id={view.entry.id} name={view.entry.name} />
              <h3
                data-testid="m1-connector-setup-name"
                className="min-w-0 truncate text-m1-title font-semibold text-m1-ink"
              >
                {view.entry.name}
              </h3>
            </div>

            <ol className="flex list-decimal flex-col gap-3 pl-5 text-m1-sm leading-5 text-m1-ink">
              <li className="pl-1">
                {view.entry.id === "slack" ? (
                  <>
                    Open <GuideLink url={SLACK_SETUP_URL} /> and create or open an internal app for
                    the workspace.
                  </>
                ) : (
                  <>
                    Open <GuideLink url={ZOOM_SETUP_URL} /> and create or open a General App.
                  </>
                )}
              </li>
              <li className="flex flex-col gap-2 pl-1">
                <p>
                  {view.entry.id === "slack"
                    ? "Add this callback URL under OAuth & Permissions:"
                    : "Add this callback URL under Basic Information:"}
                </p>
                <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                  <code
                    data-testid="m1-connector-callback-url"
                    className="m1-mono min-w-0 select-all break-all rounded-m1-xs border border-m1-line bg-m1-surface-2 px-2 py-1 text-m1-xs leading-4 text-m1-ink"
                  >
                    {setup.callbackUrl}
                  </code>
                  <button
                    type="button"
                    className={textAction}
                    data-testid="m1-connector-copy-callback"
                    onClick={() => void copy(setup.callbackUrl)}
                  >
                    {copyState === "copied" ? "Copied" : "Copy"}
                  </button>
                </div>
                {copyState === "error" ? (
                  <p role="alert" className="text-m1-xs leading-5 text-m1-danger">
                    Could not copy. Select the link instead.
                  </p>
                ) : null}
              </li>
              <li className="flex flex-col gap-2 pl-1">
                <p>
                  {view.entry.id === "slack"
                    ? "Add these scopes under User Token Scopes:"
                    : "Add these scopes in Scopes:"}
                </p>
                <ul data-testid="m1-connector-scopes" className="flex flex-wrap gap-1.5">
                  {setup.scopes.map((scope) => (
                    <li key={scope}>
                      <code className="m1-mono inline-block select-all break-all rounded-m1-xs border border-m1-line bg-m1-surface-2 px-1.5 py-0.5 text-m1-2xs leading-4 text-m1-ink">
                        {scope}
                      </code>
                    </li>
                  ))}
                </ul>
              </li>
              <li className="pl-1">
                {view.entry.id === "slack"
                  ? "From Basic Information, copy Client ID and Client Secret into the fields below."
                  : "Copy Client ID and Client Secret into the fields below."}
              </li>
            </ol>

            <p className={sectionNote}>
              {view.entry.id === "slack"
                ? "A workspace admin may need to approve or install the app."
                : "Some Zoom features need a paid plan or license."}
            </p>

            <M1Field
              label="Client ID"
              size="md"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={appClientId}
              data-testid="m1-connector-client-id"
              onChange={(event) => {
                setAppClientId(event.target.value);
                if (view.error !== null) {
                  setView({ kind: "setup", entry: view.entry, error: null });
                }
              }}
            />

            <M1Field
              label="Client Secret"
              size="md"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={appClientSecret}
              data-testid="m1-connector-client-secret"
              onChange={(event) => {
                setAppClientSecret(event.target.value);
                if (view.error !== null) {
                  setView({ kind: "setup", entry: view.entry, error: null });
                }
              }}
            />

            <p className={sectionNote}>{TRUST_COPY}</p>
          </div>

          {view.error === null ? null : (
            <p
              role="alert"
              data-testid="m1-connector-setup-error"
              className="text-m1-sm leading-5 text-m1-danger"
            >
              {view.error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <button type="button" className={textAction} onClick={close}>
              Back
            </button>
            <div className="flex flex-wrap items-center justify-end gap-3">
              <M1Button type="button" variant="secondary" size="md" onClick={close}>
                Cancel
              </M1Button>
              <M1Button
                type="button"
                variant="primary"
                size="md"
                disabled={busy}
                aria-busy={busy}
                onClick={() => continueSetup(view.entry)}
              >
                Continue
              </M1Button>
            </div>
          </div>
        </div>
      ) : null}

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
            {REQUIREMENT_NOTES[view.entry.id] === undefined ? null : (
              <p data-testid="m1-connector-requirement" className={sectionNote}>
                {REQUIREMENT_NOTES[view.entry.id]}
              </p>
            )}
            <p className={sectionNote}>{TRUST_COPY}</p>
          </div>

          {view.error === null ? null : (
            <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
              {view.error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            {view.entry.setup === null ? (
              <span />
            ) : (
              <button
                type="button"
                className={textAction}
                onClick={() => setView({ kind: "setup", entry: view.entry, error: null })}
              >
                Back
              </button>
            )}
            <div className="flex flex-wrap items-center justify-end gap-3">
              <M1Button type="button" variant="secondary" size="md" onClick={close}>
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
            <M1Button type="button" variant="secondary" size="md" onClick={close}>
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
