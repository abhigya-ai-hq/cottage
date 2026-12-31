/**
 * Device-local connectors, read and driven through the native commands.
 *
 * The browser build has no connector runtime: this module is reached only when
 * the Connectors page mounts in the native shell. Tokens never cross this file;
 * `connectors_begin`, `connectors_api_key` and `connectors_disconnect` own the
 * keychain on the native side, and the client only names the provider, the
 * account and the attempt.
 *
 * Every rejection is mapped to one short sentence a person can act on. The raw
 * error never reaches the surface, because a provider's error body is not a
 * sentence this product is allowed to show.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { defaultInvoke, type Invoke } from "@/platform/invoke";
import { hasTauriRuntime } from "@/utils/platform";

export type ConnectorCategory =
  | "productivity"
  | "communication"
  | "teams"
  | "business"
  | "developer";

export type ConnectorKind = "native" | "remoteMcp" | "address";

export type ConnectorAuth = "oauth2" | "mcpDcr" | "apiKey" | "none";

/** How a user-supplied OAuth app is registered at the provider (Slack, Zoom). */
export interface ConnectorSetup {
  readonly callbackUrl: string;
  readonly scopes: readonly string[];
}

/** One row of the closed catalog. */
export interface ConnectorCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly category: ConnectorCategory;
  readonly kind: ConnectorKind;
  readonly auth: ConnectorAuth;
  /** False when this build lacks credentials for the provider. */
  readonly available: boolean;
  /** Present only for providers that need a user-supplied OAuth app. */
  readonly setup: ConnectorSetup | null;
}

/** What a refresh found for one saved account. */
export type ConnectorStatus =
  | {
      readonly kind: "ready";
      readonly provider: string;
      readonly accountId: string;
      /** Absent when the refresh could not count the actions. */
      readonly actions: number | null;
    }
  | { readonly kind: "expired"; readonly provider: string; readonly accountId: string }
  | { readonly kind: "unsupported"; readonly provider: string; readonly reason: string };

/** The state word a tile writes. Never a pill, never a colour alone. */
export type ConnectorState = "Connected" | "Reconnect needed" | "Not available on this build";

export type ConnectorFailureKind =
  | "offline"
  | "provider"
  | "unavailable"
  | "expired"
  | "pending"
  | "used"
  | "failed"
  | "incomplete"
  | "denied"
  | "blocked"
  | "browser"
  | "unsupported"
  | "configured"
  | "mobile"
  | "unknownProvider"
  | "apiKeyProvider"
  | "notSignIn"
  | "apiKeyOnly"
  | "store"
  | "verify"
  | "exchange"
  | "remove"
  | "token"
  | "unreadable"
  | "appCredentials"
  | "port"
  | "unknown";

/** A refusal, named by kind so no caller branches on display copy. */
export interface ConnectorFailure {
  readonly ok: false;
  readonly kind: ConnectorFailureKind;
  readonly error: string;
}

export type ConnectorResult<T> = { readonly ok: true; readonly value: T } | ConnectorFailure;

export interface ConnectorBegin {
  readonly attemptId: string;
  readonly authorizeUrl: string;
  /** Whether the native shell handed the address to the system browser. */
  readonly opened: boolean;
}

/** Credentials for a user-supplied OAuth app. Held in memory, never stored here. */
export interface ConnectorAppCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface ConnectorsPort {
  catalog(): Promise<ConnectorResult<readonly ConnectorCatalogEntry[]>>;
  list(): Promise<ConnectorResult<readonly ConnectorStatus[]>>;
  begin(provider: string, app?: ConnectorAppCredentials): Promise<ConnectorResult<ConnectorBegin>>;
  reopen(attemptId: string): Promise<ConnectorResult<void>>;
  complete(attemptId: string, callbackUrl: string): Promise<ConnectorResult<ConnectorStatus>>;
  cancel(attemptId: string): Promise<ConnectorResult<void>>;
  disconnect(provider: string, accountId: string): Promise<ConnectorResult<void>>;
  apiKey(provider: string, token: string): Promise<ConnectorResult<ConnectorStatus>>;
}

/** The one table of user-facing failure sentences. Nothing else writes copy. */
const FAILURE_COPY: Readonly<Record<ConnectorFailureKind, string>> = {
  offline: "No connection. The call was not sent.",
  provider: "The provider is not responding. Try again.",
  unavailable: "That app could not be reached to start sign-in.",
  expired: "The sign-in expired. Reconnect.",
  pending: "That sign-in is still finishing.",
  used: "That sign-in already finished. Start again.",
  failed: "That sign-in could not be completed. Start again.",
  incomplete: "The sign-in did not finish. Try again.",
  denied: "The sign-in was cancelled in the browser. Start again.",
  blocked: "Cottage blocked that request. Try again.",
  browser: "The browser did not open. Try again.",
  unsupported: "This build cannot connect that app.",
  configured: "Sign-in for that app is not set up in this build.",
  mobile: "Connecting an app is not available on this device yet.",
  unknownProvider: "That app is not in the list.",
  apiKeyProvider: "That app connects with an API key.",
  notSignIn: "That app does not sign in.",
  apiKeyOnly: "That app does not connect with an API key.",
  store: "The sign-in could not be saved on this device.",
  verify: "That sign-in could not be verified.",
  exchange: "That app did not finish the sign-in.",
  remove: "That connection could not be removed.",
  token: "GitHub refused that token. Check it and try again.",
  unreadable: "Could not read the app list. Try again.",
  appCredentials: "Add this app's client ID and secret to connect.",
  port: "The local sign-in port is in use. Close the other sign-in and try again.",
  unknown: "Something went wrong. Try again."
};

/** The exact native tokens this build understands. Nothing else is a kind. */
const TOKEN_KINDS: Readonly<Record<string, ConnectorFailureKind>> = {
  offline: "offline",
  provider: "provider",
  unavailable: "unavailable",
  expired: "expired",
  pending: "pending",
  used: "used",
  failed: "failed",
  incomplete: "incomplete",
  denied: "denied",
  blocked: "blocked",
  browser: "browser",
  unsupported: "unsupported",
  configured: "configured",
  mobile: "mobile",
  unknownprovider: "unknownProvider",
  apikeyprovider: "apiKeyProvider",
  notsignin: "notSignIn",
  apikeyonly: "apiKeyOnly",
  store: "store",
  verify: "verify",
  exchange: "exchange",
  remove: "remove",
  list: "unreadable",
  token: "token",
  unreadable: "unreadable",
  appcredentials: "appCredentials",
  port: "port",
  unknown: "unknown"
};

/** The one sentence a refused token earns. It does not quote the provider. */
export const API_KEY_REFUSAL = FAILURE_COPY.token;

function errorCode(error: unknown): string {
  if (typeof error === "string") return error;
  if (error !== null && typeof error === "object") {
    const record = error as { readonly code?: unknown; readonly message?: unknown };
    if (typeof record.code === "string") return record.code;
    if (typeof record.message === "string") return record.message;
  }
  return "";
}

/**
 * The kind behind a native rejection. This is the only place a Tauri error
 * string is read, so a copy edit cannot change which branch a caller takes.
 */
export function connectorFailureKind(error: unknown): ConnectorFailureKind {
  const code = errorCode(error).toLowerCase();
  // Native refusals name their kind. Only an allowlisted token is accepted, so
  // an English copy edit cannot silently change which branch the sheet takes.
  const token = /^([A-Za-z]+):/.exec(code.trim())?.[1];
  if (token !== undefined && Object.prototype.hasOwnProperty.call(TOKEN_KINDS, token)) {
    return TOKEN_KINDS[token];
  }

  // A non-Tauri transport (and the tests that stand in for one) may still hand
  // back prose. Native builds get no prose fallback: an unknown is unknown.
  if (hasTauriRuntime()) return "unknown";

  if (/transport|network|offline|connection/.test(code)) return "offline";
  if (/authexpired|expired|revoked/.test(code)) return "expired";
  if (/provider|timeout|unavailable|responding/.test(code)) return "provider";
  if (/authrequired|auth|unauthorized/.test(code)) return "incomplete";
  if (/notallowed|blocked|forbidden/.test(code)) return "blocked";
  if (/unsupported/.test(code)) return "unsupported";
  return "unknown";
}

function failureOf(kind: ConnectorFailureKind): ConnectorFailure {
  return { ok: false, kind, error: FAILURE_COPY[kind] };
}

function failure(error: unknown, kind = connectorFailureKind(error)): ConnectorFailure {
  return failureOf(kind);
}

/** One refusal, for a story or test that wants a named kind. */
export function connectorFailureFor(kind: ConnectorFailureKind): ConnectorFailure {
  return failureOf(kind);
}

/** A refused token is a token problem before it is a transport problem. */
function apiKeyKind(error: unknown): ConnectorFailureKind {
  const code = errorCode(error).toLowerCase();
  if (/token|unauthorized|forbidden|invalid|401|403/.test(code)) return "token";
  return connectorFailureKind(error);
}

/** The written state for a status, in the order the design doc names them. */
export function statusState(status: ConnectorStatus): ConnectorState {
  switch (status.kind) {
    case "ready":
      return "Connected";
    case "expired":
      return "Reconnect needed";
    case "unsupported":
      return "Not available on this build";
  }
}

/** A catalog tile's written state, or null when it can be connected. */
export function catalogEntryState(entry: ConnectorCatalogEntry): ConnectorState | null {
  return entry.available && entry.kind !== "address" ? null : "Not available on this build";
}

/** The account the status belongs to. An unsupported build names none. */
export function statusAccount(status: ConnectorStatus): string | null {
  return status.kind === "unsupported" ? null : status.accountId;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

const CATEGORIES: ReadonlySet<string> = new Set([
  "productivity",
  "communication",
  "teams",
  "business",
  "developer"
]);
const KINDS: ReadonlySet<string> = new Set(["native", "remoteMcp", "address"]);
const AUTHS: ReadonlySet<string> = new Set(["oauth2", "mcpDcr", "apiKey", "none"]);

function parseSetup(value: unknown): ConnectorSetup | null | undefined {
  if (value === null || value === undefined) return null;
  const row = record(value);
  if (row === null) return undefined;
  const callbackUrl = text(row.callbackUrl);
  if (callbackUrl === null || !Array.isArray(row.scopes) || row.scopes.length === 0) {
    return undefined;
  }
  const scopes: string[] = [];
  for (const item of row.scopes) {
    const scope = text(item);
    if (scope === null) return undefined;
    scopes.push(scope);
  }
  return { callbackUrl, scopes };
}

function catalogEntries(value: unknown): ConnectorCatalogEntry[] | null {
  if (!Array.isArray(value)) return null;

  const entries: ConnectorCatalogEntry[] = [];
  for (const item of value) {
    const row = record(item);
    if (row === null) return null;
    const id = text(row.id);
    const name = text(row.name);
    const summary = text(row.summary);
    const category = text(row.category);
    const kind = text(row.kind);
    const auth = text(row.auth);
    const available = typeof row.available === "boolean" ? row.available : null;
    const setup = parseSetup(row.setup);
    if (
      id === null ||
      name === null ||
      summary === null ||
      category === null ||
      kind === null ||
      auth === null ||
      available === null ||
      setup === undefined ||
      !CATEGORIES.has(category) ||
      !KINDS.has(kind) ||
      !AUTHS.has(auth)
    ) {
      return null;
    }
    entries.push({
      id,
      name,
      summary,
      category: category as ConnectorCategory,
      kind: kind as ConnectorKind,
      auth: auth as ConnectorAuth,
      available,
      setup
    });
  }
  return entries;
}

/** Reads one tagged status, the shape the native enum serialises. */
export function parseStatus(value: unknown): ConnectorStatus | null {
  const row = record(value);
  if (row === null) return null;

  const ready = record(row.ready);
  if (ready !== null) {
    const provider = text(ready.provider);
    const accountId = text(ready.accountId);
    const actions = ready.actions;
    if (actions !== undefined && actions !== null) {
      if (typeof actions !== "number" || !Number.isInteger(actions) || actions < 0) return null;
    }
    if (provider === null || accountId === null) return null;
    return {
      kind: "ready",
      provider,
      accountId,
      actions: typeof actions === "number" ? actions : null
    };
  }

  const expired = record(row.expired);
  if (expired !== null) {
    const provider = text(expired.provider);
    const accountId = text(expired.accountId);
    if (provider === null || accountId === null) return null;
    return { kind: "expired", provider, accountId };
  }

  const unsupported = record(row.unsupported);
  if (unsupported !== null) {
    const provider = text(unsupported.provider);
    const reason = text(unsupported.reason);
    if (provider === null || reason === null) return null;
    return { kind: "unsupported", provider, reason };
  }

  return null;
}

function statusList(value: unknown): ConnectorStatus[] | null {
  if (!Array.isArray(value)) return null;
  const statuses: ConnectorStatus[] = [];
  for (const item of value) {
    const status = parseStatus(item);
    if (status === null) return null;
    statuses.push(status);
  }
  return statuses;
}

function beginResult(value: unknown): ConnectorBegin | null {
  const row = record(value);
  if (row === null) return null;
  const attemptId = text(row.attemptId);
  const authorizeUrl = text(row.authorizeUrl);
  const opened = row.opened;
  return attemptId === null || authorizeUrl === null || typeof opened !== "boolean"
    ? null
    : { attemptId, authorizeUrl, opened };
}

function token(value: string): string {
  return value.trim();
}

export interface ConnectorsPortOptions {
  readonly invoke?: Invoke;
}

/** Thin typed wrappers over the native commands. */
export function createConnectorsPort(options: ConnectorsPortOptions = {}): ConnectorsPort {
  const invoke = options.invoke ?? defaultInvoke;

  return {
    async catalog() {
      try {
        const entries = catalogEntries(await invoke("connectors_catalog", {}));
        return entries === null ? failureOf("unreadable") : { ok: true, value: entries };
      } catch (error) {
        return failure(error);
      }
    },

    async list() {
      try {
        const statuses = statusList(await invoke("connectors_list", {}));
        return statuses === null ? failureOf("unreadable") : { ok: true, value: statuses };
      } catch (error) {
        return failure(error);
      }
    },

    async begin(provider, app) {
      try {
        const result = beginResult(
          await invoke("connectors_begin", {
            provider,
            appClientId: app?.clientId ?? null,
            appClientSecret: app?.clientSecret ?? null
          })
        );
        return result === null ? failureOf("unknown") : { ok: true, value: result };
      } catch (error) {
        return failure(error);
      }
    },

    async reopen(attemptId) {
      try {
        await invoke("connectors_open", { attemptId });
        return { ok: true, value: undefined };
      } catch (error) {
        return failure(error);
      }
    },

    async complete(attemptId, callbackUrl) {
      try {
        const status = parseStatus(await invoke("connectors_complete", { attemptId, callbackUrl }));
        return status === null ? failureOf("unknown") : { ok: true, value: status };
      } catch (error) {
        return failure(error);
      }
    },

    async cancel(attemptId) {
      try {
        await invoke("connectors_cancel", { attemptId });
        return { ok: true, value: undefined };
      } catch (error) {
        return failure(error);
      }
    },

    async disconnect(provider, accountId) {
      try {
        await invoke("connectors_disconnect", { provider, accountId });
        return { ok: true, value: undefined };
      } catch (error) {
        return failure(error);
      }
    },

    async apiKey(provider, secret) {
      const value = token(secret);
      if (value === "") return failureOf("token");
      try {
        const status = parseStatus(await invoke("connectors_api_key", { provider, token: value }));
        return status === null ? failureOf("token") : { ok: true, value: status };
      } catch (error) {
        return failure(error, apiKeyKind(error));
      }
    }
  };
}

/** The identity a row keeps across a refresh or a reconnect. */
export function connectorKey(status: ConnectorStatus): string {
  return `${status.provider}:${status.kind === "unsupported" ? "" : status.accountId}`;
}

export interface UseConnectors {
  readonly catalog: readonly ConnectorCatalogEntry[];
  readonly statuses: readonly ConnectorStatus[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly begin: ConnectorsPort["begin"];
  readonly reopen: ConnectorsPort["reopen"];
  readonly complete: ConnectorsPort["complete"];
  readonly cancel: ConnectorsPort["cancel"];
  readonly disconnect: ConnectorsPort["disconnect"];
  readonly apiKey: ConnectorsPort["apiKey"];
  readonly reload: () => Promise<void>;
}

/**
 * Loads the catalog and the saved accounts once, then keeps the list in step
 * with the actions this surface performs. The port is replaceable so stories
 * and tests never reach a native command.
 */
export function useConnectors(options: { readonly port?: ConnectorsPort } = {}): UseConnectors {
  const portRef = useRef<ConnectorsPort>(options.port ?? createConnectorsPort());
  const port = portRef.current;
  const [catalog, setCatalog] = useState<readonly ConnectorCatalogEntry[]>([]);
  const [statuses, setStatuses] = useState<readonly ConnectorStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const reload = useCallback(async (): Promise<void> => {
    const [catalogResult, listResult] = await Promise.all([port.catalog(), port.list()]);
    if (!mountedRef.current) return;

    if (catalogResult.ok) setCatalog(catalogResult.value);
    if (listResult.ok) setStatuses(listResult.value);
    setError(catalogResult.ok ? (listResult.ok ? null : listResult.error) : catalogResult.error);
    setLoading(false);
  }, [port]);

  useEffect(() => {
    mountedRef.current = true;
    void reload();
    return () => {
      mountedRef.current = false;
    };
  }, [reload]);

  const remember = useCallback((status: ConnectorStatus): void => {
    setStatuses((current) => {
      const key = connectorKey(status);
      const next = current.filter((entry) => connectorKey(entry) !== key);
      return [...next, status];
    });
  }, []);

  const begin = useCallback<ConnectorsPort["begin"]>(
    async (provider, app) => port.begin(provider, app),
    [port]
  );

  const reopen = useCallback<ConnectorsPort["reopen"]>(
    async (attemptId) => port.reopen(attemptId),
    [port]
  );

  const complete = useCallback<ConnectorsPort["complete"]>(
    async (attemptId, callbackUrl) => {
      const result = await port.complete(attemptId, callbackUrl);
      if (result.ok) remember(result.value);
      return result;
    },
    [port, remember]
  );

  const cancel = useCallback<ConnectorsPort["cancel"]>(
    async (attemptId) => port.cancel(attemptId),
    [port]
  );

  const disconnect = useCallback<ConnectorsPort["disconnect"]>(
    async (provider, accountId) => {
      const result = await port.disconnect(provider, accountId);
      if (result.ok) {
        setStatuses((current) =>
          current.filter(
            (entry) =>
              !(
                entry.provider === provider &&
                entry.kind !== "unsupported" &&
                entry.accountId === accountId
              )
          )
        );
      }
      return result;
    },
    [port]
  );

  const apiKey = useCallback<ConnectorsPort["apiKey"]>(
    async (provider, secret) => {
      const result = await port.apiKey(provider, secret);
      if (result.ok) remember(result.value);
      return result;
    },
    [port, remember]
  );

  return {
    catalog,
    statuses,
    loading,
    error,
    begin,
    reopen,
    complete,
    cancel,
    disconnect,
    apiKey,
    reload
  };
}
