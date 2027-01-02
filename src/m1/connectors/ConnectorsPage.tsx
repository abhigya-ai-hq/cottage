/**
 * Connectors, as a place rather than a settings section.
 *
 * One page: what is connected on this device, then the closed catalog grouped by
 * category. Every provider is a tile with its mark and one action: `Connect`
 * opens the connect sheet, which carries the consent, the wait and the result;
 * a saved account disconnects from its Disconnect control in place. The page
 * owns the same port the settings section used to, so the native commands and
 * their failure sentences are unchanged.
 */

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Plus, Search, X } from "lucide-react";
import { hasTauriRuntime } from "@/utils/platform";
import { cn } from "@/utils/utils";
import { M1Button } from "../ui/M1Button";
import { M1Field } from "../ui/M1Field";
import { M1IconButton } from "../ui/M1IconButton";
import { sectionNote } from "../settings/settingsChrome";
import { ConnectSheet } from "./ConnectSheet";
import { ConnectorMark } from "./ConnectorMark";
import { connectorGroups, providerName } from "./connectorCatalog";
import {
  catalogEntryState,
  connectorKey,
  statusAccount,
  statusState,
  useConnectors,
  type ConnectorCatalogEntry,
  type ConnectorFailure,
  type ConnectorStatus,
  type ConnectorsPort
} from "./useConnectors";

/** What the native shell reports when a loopback callback arrives. */
export type ConnectorCallbackHandler = (attemptId: string, callbackUrl: string) => void;

/** How this surface subscribes. Replaceable so a test can drive the event. */
export type ConnectorCallbackSubscribe = (handler: ConnectorCallbackHandler) => Promise<() => void>;

async function subscribeToConnectorCallbacks(
  handler: ConnectorCallbackHandler
): Promise<() => void> {
  if (!hasTauriRuntime()) return () => {};

  const { listen } = await import("@tauri-apps/api/event");
  return listen<{ readonly attemptId?: unknown; readonly callbackUrl?: unknown }>(
    "connectors-callback",
    (event) => {
      const { attemptId, callbackUrl } = event.payload ?? {};
      if (typeof attemptId !== "string" || typeof callbackUrl !== "string") return;
      handler(attemptId, callbackUrl);
    }
  );
}

const SECTION_LABEL_CLASS =
  "text-m1-2xs font-medium uppercase leading-4 tracking-[0.06em] text-m1-ink-3";

/**
 * A catalog tile is one control: the whole face is focusable and Enter opens the
 * connect sheet. A saved account is a plain face with one text control,
 * Disconnect, so only that control acts. The grid is one column on a phone, two
 * at 700 px and three at 1100 px, so a wide window reads as a directory and a
 * phone as a list.
 */
const GRID_CLASS = "grid grid-cols-1 gap-4 m1-grid:grid-cols-2 m1-grid-wide:grid-cols-3";

const TILE_CLASS =
  "flex h-full w-full min-w-0 items-center gap-3 rounded-m1-md border border-m1-line bg-m1-surface p-4 text-left transition-colors duration-120 ease-m1-out";

const DISCONNECT_CLASS =
  "relative -mr-1 inline-flex min-h-7 shrink-0 items-center rounded-m1-xs px-1 text-m1-xs font-medium leading-5 text-m1-danger transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:bg-m1-danger-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text disabled:pointer-events-none disabled:text-m1-disabled-ink";

function TileFace({
  id,
  name,
  state,
  trailing
}: {
  id: string;
  name: string;
  state: string | null;
  trailing: ReactNode;
}) {
  const needsAction = state === "Reconnect needed";
  return (
    <>
      <ConnectorMark id={id} name={name} variant="housing" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          title={name}
          className="min-w-0 truncate text-m1-body font-semibold leading-6 text-m1-ink"
        >
          {name}
        </span>
        {state === null || state === "" ? null : (
          <span
            title={state}
            className={cn(
              "min-w-0 text-pretty text-m1-xs leading-5",
              needsAction ? "text-m1-warning" : "text-m1-ink-2"
            )}
          >
            {state}
          </span>
        )}
      </span>
      {trailing}
    </>
  );
}

/** One tile. A tile with no action is a plain face: no focus, no hover. */
function ConnectorTile({
  testId,
  id,
  name,
  state,
  action,
  busy = false,
  buttonRef,
  onActivate,
  onDisconnect
}: {
  testId: string;
  id: string;
  name: string;
  state: string | null;
  action: string | null;
  busy?: boolean;
  buttonRef?: (node: HTMLButtonElement | null) => void;
  onActivate?: () => void;
  onDisconnect?: () => void;
}) {
  const trailing =
    action === null ? null : action === "Connect" ? (
      <>
        <span aria-hidden="true" className="grid h-5 w-5 shrink-0 place-items-center text-m1-ink">
          <Plus className="h-5 w-5" />
        </span>
        <span className="sr-only">Connect</span>
      </>
    ) : (
      <button
        ref={buttonRef}
        type="button"
        data-testid={`m1-connector-disconnect-${id}`}
        aria-label={`Disconnect ${name}`}
        disabled={busy}
        aria-busy={busy ? true : undefined}
        className={DISCONNECT_CLASS}
        onClick={onDisconnect}
      >
        {action}
      </button>
    );
  const face = <TileFace id={id} name={name} state={state} trailing={trailing} />;
  if (onActivate === undefined) {
    return (
      <div data-testid={testId} className={TILE_CLASS}>
        {face}
      </div>
    );
  }
  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={testId}
      aria-haspopup="dialog"
      className={cn(
        TILE_CLASS,
        "hover:bg-m1-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
      )}
      onClick={onActivate}
    >
      {face}
    </button>
  );
}

export interface ConnectorsPageProps {
  readonly onBack: () => void;
  /** Drawn when the rail is collapsed and nothing else returns to the chat. */
  readonly showBack?: boolean;
  /** Story and test seam. Production leaves this to the native port. */
  readonly port?: ConnectorsPort;
  /** Test seam for the native callback channel. */
  readonly subscribe?: ConnectorCallbackSubscribe;
  /** Opens the feedback sheet for a new app request. */
  readonly onRequestApp?: () => void;
}

/**
 * The Connectors page. A destination in the rail, so it has a title, a search
 * field, then what is connected and what can be connected.
 */
export function ConnectorsPage({
  onBack,
  showBack = false,
  port,
  subscribe = subscribeToConnectorCallbacks,
  onRequestApp
}: ConnectorsPageProps) {
  const connectors = useConnectors({ port });
  const [query, setQuery] = useState("");
  const [connectEntry, setConnectEntry] = useState<ConnectorCatalogEntry | null>(null);
  const [disconnectingKey, setDisconnectingKey] = useState<string | null>(null);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [callbackFailure, setCallbackFailure] = useState<{
    readonly attemptId: string;
    readonly failure: ConnectorFailure;
  } | null>(null);
  // Set once the native callback reaches the app: from then on the attempt is
  // consumed and the sheet must not offer Cancel.
  const [callbackDispatched, setCallbackDispatched] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tileRefs = useRef(new Map<string, HTMLButtonElement>());
  const disconnectingRef = useRef<string | null>(null);
  // Which attempt the sheet is showing. Set by the sheet; a callback for any
  // other attempt must not close it.
  const activeAttemptRef = useRef<string | null>(null);
  const idBase = useId();

  // The page is the surface, so focus lands on it rather than on the chat that
  // is still mounted underneath.
  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  // The native side answers the browser round trip on its own channel, because
  // the provider redirects to a loopback listener rather than to a route here.
  // Only the attempt the sheet is showing may close it; another attempt's
  // completion just refreshes the list.
  const complete = connectors.complete;
  const reload = connectors.reload;

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void subscribe((attemptId, callbackUrl) => {
      if (activeAttemptRef.current === attemptId) setCallbackDispatched(true);
      void complete(attemptId, callbackUrl).then((result) => {
        if (disposed) return;
        if (!result.ok) {
          // Only the attempt on screen may paint an error there.
          if (activeAttemptRef.current === attemptId) {
            setCallbackFailure({ attemptId, failure: result });
          }
          return;
        }

        const current = activeAttemptRef.current === attemptId;
        if (current) {
          activeAttemptRef.current = null;
          setConnectEntry(null);
        }
        const key = connectorKey(result.value);
        void reload().then(() => {
          if (!disposed && current) setFocusKey(key);
        });
      });
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [complete, reload, subscribe]);

  const handleAttemptChange = useCallback((attemptId: string | null) => {
    activeAttemptRef.current = attemptId;
    setCallbackDispatched(false);
    if (attemptId !== null) setCallbackFailure(null);
  }, []);

  // The new tile is the answer to the connect flow, so focus goes there rather
  // than back to the control that opened the sheet.
  useEffect(() => {
    if (focusKey === null) return;
    const node = tileRefs.current.get(focusKey);
    if (node === undefined) return;
    node.focus();
    setFocusKey(null);
  }, [focusKey, connectors.statuses]);

  const needle = query.trim().toLowerCase();
  const querying = needle !== "";

  function matches(name: string, summary: string): boolean {
    if (!querying) return true;
    return name.toLowerCase().includes(needle) || summary.toLowerCase().includes(needle);
  }

  const liveStatuses = connectors.statuses.filter((status) => status.kind !== "unsupported");
  const connected = liveStatuses.filter((status) =>
    matches(
      providerName(status.provider, connectors.catalog),
      connectors.catalog.find((entry) => entry.id === status.provider)?.summary ?? ""
    )
  );

  const connectedProviders = new Set(liveStatuses.map((status) => status.provider));
  const available = connectors.catalog.filter(
    (entry) =>
      entry.available &&
      entry.kind !== "address" &&
      !connectedProviders.has(entry.id) &&
      matches(entry.name, entry.summary)
  );
  const groups = connectorGroups(available);
  const noMatches = querying && connected.length === 0 && available.length === 0;

  const searchId = `${idBase}-search`;

  async function handleDisconnect(status: ConnectorStatus): Promise<void> {
    const key = connectorKey(status);
    const account = statusAccount(status);
    if (account === null || disconnectingRef.current !== null) return;
    disconnectingRef.current = key;
    setDisconnectingKey(key);
    setDisconnectError(null);
    const result = await connectors.disconnect(status.provider, account);
    disconnectingRef.current = null;
    setDisconnectingKey(null);
    if (!result.ok) {
      setDisconnectError(result.error);
      return;
    }
    // The saved tile leaves the page; the app returns to the catalog, so focus
    // follows it there.
    setFocusKey(status.provider);
  }

  const pageError = disconnectError ?? connectors.error;

  return (
    <div
      ref={rootRef}
      data-testid="m1-connectors-page"
      tabIndex={-1}
      role="region"
      aria-labelledby="m1-connectors-title"
      className="m1-scroll flex min-h-0 min-w-0 flex-1 justify-center overflow-y-auto overflow-x-clip focus:outline-none ![scrollbar-gutter:auto] md:![scrollbar-gutter:stable_both-edges] [@media(max-width:767px)]:![scrollbar-width:none] [@media(max-width:767px)]:[&::-webkit-scrollbar]:hidden"
    >
      <div className="flex w-full max-w-[880px] flex-col gap-8 px-4 py-6 md:px-6 md:py-8">
        <header className="flex flex-col gap-2">
          <div className="flex min-w-0 items-start gap-2">
            {showBack ? (
              <M1IconButton aria-label="Back to thread" onClick={onBack}>
                <ArrowLeft />
              </M1IconButton>
            ) : null}
            <div className="flex min-w-0 flex-1 flex-col">
              <h1
                id="m1-connectors-title"
                data-testid="m1-connectors-title"
                tabIndex={-1}
                className="text-m1-display font-semibold text-m1-ink focus:outline-none"
              >
                Apps
              </h1>
            </div>
            {onRequestApp === undefined ? null : (
              <M1Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="m1-connectors-request-app"
                onClick={onRequestApp}
                className="shrink-0"
              >
                Request an app
              </M1Button>
            )}
          </div>
        </header>

        <div className="flex flex-col gap-2">
          <M1Field
            ref={searchRef}
            id={searchId}
            label={<span className="sr-only">Search apps</span>}
            size="md"
            type="search"
            value={query}
            placeholder="Search apps"
            data-testid="m1-connectors-search"
            leading={<Search aria-hidden="true" strokeWidth={1.75} className="h-4 w-4" />}
            trailing={
              query === "" ? undefined : (
                <M1IconButton
                  aria-label="Clear search"
                  data-testid="m1-connectors-search-clear"
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  <X aria-hidden="true" strokeWidth={1.75} />
                </M1IconButton>
              )
            }
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        {pageError === null ? null : (
          <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
            {pageError}
          </p>
        )}

        {connected.length > 0 ? (
          <ul className={cn(GRID_CLASS, "last:pb-8")}>
            {connected.map((status) => {
              const key = connectorKey(status);
              const name = providerName(status.provider, connectors.catalog);
              const account = statusAccount(status);
              const busy = disconnectingKey === key;
              return (
                <li key={key}>
                  <ConnectorTile
                    testId={`m1-connector-tile-${key}`}
                    id={status.provider}
                    name={name}
                    state={statusState(status)}
                    action={account === null ? null : busy ? "Disconnecting…" : "Disconnect"}
                    busy={busy}
                    buttonRef={
                      account === null
                        ? undefined
                        : (node) => {
                            if (node === null) tileRefs.current.delete(key);
                            else tileRefs.current.set(key, node);
                          }
                    }
                    onDisconnect={
                      account === null ? undefined : () => void handleDisconnect(status)
                    }
                  />
                </li>
              );
            })}
          </ul>
        ) : null}

        {groups.map((group) => {
          const headingId = `${idBase}-${group.category}`;
          return (
            <section
              key={group.category}
              aria-labelledby={headingId}
              className="flex flex-col gap-4 last:pb-8"
            >
              <h2 id={headingId} className={SECTION_LABEL_CLASS}>
                {group.heading}
              </h2>
              <ul className={GRID_CLASS}>
                {group.entries.map((entry) => {
                  const state = catalogEntryState(entry);
                  const connectable = state === null;
                  return (
                    <li key={entry.id}>
                      <ConnectorTile
                        testId={`m1-connector-tile-${entry.id}`}
                        id={entry.id}
                        name={entry.name}
                        state={state}
                        action={connectable ? "Connect" : null}
                        buttonRef={
                          connectable
                            ? (node) => {
                                if (node === null) tileRefs.current.delete(entry.id);
                                else tileRefs.current.set(entry.id, node);
                              }
                            : undefined
                        }
                        onActivate={connectable ? () => setConnectEntry(entry) : undefined}
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}

        {noMatches ? <p className={sectionNote}>No app matches that search.</p> : null}
      </div>

      <ConnectSheet
        open={connectEntry !== null}
        entry={connectEntry}
        onOpenChange={(open) => {
          if (!open) setConnectEntry(null);
        }}
        begin={connectors.begin}
        reopen={connectors.reopen}
        cancel={connectors.cancel}
        apiKey={connectors.apiKey}
        onConnected={(status) => setFocusKey(connectorKey(status))}
        callbackFailure={callbackFailure}
        callbackDispatched={callbackDispatched}
        onAttemptChange={handleAttemptChange}
      />
    </div>
  );
}
