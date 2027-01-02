/**
 * Connection state for the local-first transcript.
 *
 * Reading history never touches the network. Evolu opens its encrypted
 * database from disk and answers queries locally, so a transcript stays
 * readable with no connection at all. Only the two network paths care: sync to
 * the relay, and inference through the proxy. So this module answers one
 * question for the UI, "can the app reach its sync service", and deliberately
 * does not answer "is anything broken". A relay that cannot be reached is not
 * an error, and being offline is not a failure.
 *
 * Two signals are combined, because neither is honest alone:
 *
 * - `navigator.onLine` is authoritative when it says `false` and nothing
 *   contradicts it: the platform knows its own interfaces are down, and knows
 *   it before any socket times out. It has known false negatives — a VPN that
 *   has not converged, a captive portal, a desktop webview — so a transport
 *   that is `Open` outranks it, and `true` on its own proves nothing.
 * - The relay transports Evolu already tracks say whether a WebSocket is open.
 *   That is the only evidence a path to the service works, but on its own it
 *   cannot tell a dead relay from a device with no network: Evolu documents
 *   `Disconnected` as a connection that closed or failed, and says explicitly
 *   that it cannot tell the two apart.
 *
 * Hence the rules: `false` from the platform with no open transport is
 * `offline`; every transport open is `online`; a set that is part open and
 * part failed is `degraded`; and a set with no open transport is never more
 * than `degraded`, with the cause the copy names. Nothing here reports an
 * error state; the sync status already owns failures, and reusing its tone for
 * a lost connection is what made an offline reader look like a failure.
 *
 * ## Precedence
 *
 * Every surface that renders this must apply the same order, highest first:
 *
 * 1. A real failure wins. A sync `Error`, a failed trust check, or an account
 *    notice is the thing the reader has to act on, and it keeps its tone.
 *    Being offline never overrides a failure tone.
 * 2. Otherwise, when `m1ConnectivityStatusLine` returns a line, that line
 *    replaces the sync wording ("Up to date", "Waiting to sync") and the
 *    storage wording in the colophon and Settings.
 * 3. Otherwise every surface keeps its own line.
 *
 * The copy is quiet by construction: a status line, not an alert. It is meant
 * for an element that stays mounted with `role="status"`, so a screen reader
 * announces the change without a dialog or a toast.
 */

import type { EvoluDeps, Name } from "@evolu/common";
import {
  syncStateToRelaySyncStates,
  type OwnerId,
  type SyncConnection,
  type SyncState
} from "@evolu/common/local-first";
import { useCallback, useSyncExternalStore } from "react";
import type { M1EvoluRuntime } from "./evoluRuntime";
import type { AdmissionBlockedReason } from "./relay";

/** What one relay transport is doing, in Evolu's own terms. */
export type M1RelayConnection = "connecting" | "open" | "disconnected";

export interface M1RelayLink {
  readonly connection: M1RelayConnection;
}

/**
 * The three connection states, plus `unknown` for "no evidence yet".
 *
 * - `online`: every relay transport is open.
 * - `degraded`: some paths work and some do not, or none of them work while
 *   the platform still believes it has a network. Reads are unaffected; sync
 *   is partial or stalled.
 * - `offline`: the platform says its interfaces are down and no transport
 *   contradicts it.
 * - `unknown`: nothing has opened or failed yet, or no relay is configured.
 *   The UI says nothing and leaves the existing sync line in place.
 *
 * A `degraded` cause is always the reason the copy gives:
 *
 * - `partial`: at least one transport is open and every other one has failed.
 * - `unreachable`: no transport is open and every one has failed.
 * - `platform-offline`: the platform reports no network, but a transport is
 *   open, so the flag is stale rather than the connection lost.
 */
export type M1ConnectivityState =
  | { readonly status: "unknown" }
  | { readonly status: "online" }
  | {
      readonly status: "degraded";
      readonly cause: "partial" | "unreachable" | "platform-offline";
      /** Relays that refused this owner while another relay still syncs. */
      readonly blocked?: readonly M1BlockedRelay[];
    }
  | { readonly status: "offline" }
  /**
   * The local database is open and readable, but this device is not admitted to
   * the encrypted relay yet. `blocked` is a server verdict that will not heal
   * by retrying; `not-admitted` covers checking, a network failure, and a
   * timeout, all of which may.
   */
  | {
      readonly status: "local";
      readonly cause: "not-admitted" | "blocked";
      readonly reason?: AdmissionBlockedReason;
    };

// Shared constants: `useSyncExternalStore` compares snapshots by identity, so a
// fresh object per render would loop forever.
const UNKNOWN: M1ConnectivityState = { status: "unknown" };
const ONLINE: M1ConnectivityState = { status: "online" };
const DEGRADED_PARTIAL: M1ConnectivityState = { status: "degraded", cause: "partial" };
const DEGRADED_UNREACHABLE: M1ConnectivityState = { status: "degraded", cause: "unreachable" };
const DEGRADED_PLATFORM_OFFLINE: M1ConnectivityState = {
  status: "degraded",
  cause: "platform-offline"
};
const OFFLINE: M1ConnectivityState = { status: "offline" };
const LOCAL_NOT_ADMITTED: M1ConnectivityState = { status: "local", cause: "not-admitted" };
const localBlocked = new Map<AdmissionBlockedReason | "unknown", M1ConnectivityState>();

function localBlockedState(reason?: AdmissionBlockedReason): M1ConnectivityState {
  const key = reason ?? "unknown";
  const cached = localBlocked.get(key);
  if (cached !== undefined) return cached;
  const state: M1ConnectivityState =
    reason === undefined
      ? { status: "local", cause: "blocked" }
      : { status: "local", cause: "blocked", reason };
  localBlocked.set(key, state);
  return state;
}

export const M1_OFFLINE_LABEL = "Offline";
export const M1_OFFLINE_DETAIL =
  "You're offline. Saved conversations are still readable; nothing is sent until the connection returns.";
export const M1_LOCAL_ONLY_LABEL = "Saved here";
export const M1_LOCAL_ONLY_DETAIL =
  "Saved on this device. Not saving to your account until this device is approved.";
export const M1_SYNC_PAUSED_LABEL = "Saving paused";
export const M1_SYNC_UNREACHABLE_LABEL = "Can't reach your account";
export const M1_SYNC_UNREACHABLE_DETAIL =
  "Your account server can't be reached. Saved conversations are still readable; changes save when it returns.";
export const M1_SYNC_PARTIAL_LABEL = "Partly saved";
export const M1_SYNC_PARTIAL_DETAIL =
  "An account server is unreachable. Saved conversations are still readable; changes save when it returns.";
export const M1_STILL_CONNECTED_LABEL = "Still connected";
export const M1_STILL_CONNECTED_DETAIL =
  "This device reports no network, but the account server is connected. Saved conversations stay readable.";

// One cached state per set of blocked relays: `useSyncExternalStore` compares
// snapshots by identity, so a fresh object per render would loop forever.
const blockedPartial = new Map<string, M1ConnectivityState>();
const blockedUnreachable = new Map<string, M1ConnectivityState>();

function blockedKey(blocked: readonly M1BlockedRelay[]): string {
  return blocked.map((entry) => `${entry.label}\u0000${entry.reason}`).join("\u0001");
}

function blockedPartialState(blocked: readonly M1BlockedRelay[]): M1ConnectivityState {
  const key = blockedKey(blocked);
  const cached = blockedPartial.get(key);
  if (cached !== undefined) return cached;
  const state: M1ConnectivityState = { status: "degraded", cause: "partial", blocked };
  blockedPartial.set(key, state);
  return state;
}

function blockedUnreachableState(blocked: readonly M1BlockedRelay[]): M1ConnectivityState {
  const key = blockedKey(blocked);
  const cached = blockedUnreachable.get(key);
  if (cached !== undefined) return cached;
  const state: M1ConnectivityState = { status: "degraded", cause: "unreachable", blocked };
  blockedUnreachable.set(key, state);
  return state;
}

/** Label plus fixed reason, never a raw control-plane message. */
function blockedReasonsText(blocked: readonly M1BlockedRelay[]): string {
  return blocked
    .map((entry) => `${entry.label}: ${m1AdmissionBlockedReasonText(entry.reason)}`)
    .join("; ");
}

/**
 * The safe line for an admitted workspace with one or more blocked relays. Only
 * the relay label and the fixed reason text appear; a control-plane message is
 * never rendered.
 */
export function m1BlockedRelaysDetail(blocked: readonly M1BlockedRelay[]): string {
  return `Saved threads are still readable and save to your account. Blocked: ${blockedReasonsText(blocked)}.`;
}

/** The safe, user-facing reason a blocked admission gives. */
export function m1AdmissionBlockedReasonText(reason?: AdmissionBlockedReason): string {
  switch (reason) {
    case "registration-required":
      return "this device isn't approved yet";
    case "inactive":
      return "this account is inactive";
    case "public-lookup-unconfigured":
    case "pass-issuance-unconfigured":
      return "device approval isn't set up in this version";
    case "registration-conflict":
      return "another account is already set up for this sign-in";
    case "quota-taken":
      return "your account's storage is already in use";
    case "replace-required":
      return "this device is linked to another account; other devices must be linked again or restored with your current recovery key";
    case "pass-refused":
      return "our servers refused this request; try again";
    case "workspace-reset":
      return "your account was reset on another device";
    default:
      return "this device hasn't been approved yet";
  }
}

export function m1SyncPausedDetail(reason?: AdmissionBlockedReason): string {
  return `Your threads are readable and exportable. Saving to your account is paused: ${m1AdmissionBlockedReasonText(reason)}.`;
}

/**
 * The local owner's relay admission as the connectivity model needs it. It is
 * deliberately not the full admission result: only whether the device may sync
 * and, when it may not, the safe reason. An admitted owner may still have
 * blocked relays; only their labels and reasons cross this boundary, never a
 * raw control-plane message.
 */
export type M1AdmissionLink =
  | { readonly status: "checking" }
  | {
      readonly status: "admitted";
      /** Relays that refused this owner while another relay still syncs. */
      readonly blocked?: readonly M1BlockedRelay[];
    }
  | { readonly status: "blocked"; readonly reason: AdmissionBlockedReason }
  | { readonly status: "retryable" }
  | { readonly status: "error" };

/** One relay that refused this owner. Only safe label/reason copy crosses here. */
export interface M1BlockedRelay {
  readonly label: string;
  readonly reason: AdmissionBlockedReason;
}

export interface M1ConnectivityInput {
  /** `navigator.onLine`, or null where the platform exposes no such flag. */
  readonly browserOnline: boolean | null;
  /** One entry per relay transport Evolu tracks for this owner. */
  readonly relays: readonly M1RelayLink[];
  /** Admission for the local owner; null when there is no owner yet. */
  readonly admission?: M1AdmissionLink | null;
}

function relayConnection(connection: SyncConnection): M1RelayConnection {
  switch (connection.type) {
    case "Open":
      return "open";
    case "Disconnected":
      return "disconnected";
    case "Connecting":
      return "connecting";
  }
}

/**
 * The relays Evolu is syncing this owner through, from the sync snapshot the
 * app already subscribes to. An owner whose transports are still being claimed
 * has no routes yet, which reads as no evidence rather than as a lost
 * connection.
 */
export function relayLinksFromSyncState(
  state: SyncState | null,
  name: Name,
  ownerId: OwnerId
): M1RelayLink[] {
  return syncStateToRelaySyncStates(state, name, ownerId).map(({ transport }) => ({
    connection: relayConnection(transport.connection)
  }));
}

/** Classifies one observation. Pure, so the state model is testable on its own. */
export function deriveM1Connectivity(input: M1ConnectivityInput): M1ConnectivityState {
  const { browserOnline, relays } = input;

  let open = 0;
  let disconnected = 0;
  for (const relay of relays) {
    if (relay.connection === "open") open += 1;
    else if (relay.connection === "disconnected") disconnected += 1;
  }

  // Admission is a capability, not a path. While the local owner is not
  // admitted, a failing transport through a reachable relay is not a lost
  // connection; it is the expected state of a local-only workspace. Offline
  // still outranks it, because nothing is failing and nothing can be retried
  // until the network returns.
  const admission = input.admission ?? null;
  if (admission !== null && admission.status !== "admitted") {
    if (browserOnline === false) return OFFLINE;
    return admission.status === "blocked"
      ? localBlockedState(admission.reason)
      : LOCAL_NOT_ADMITTED;
  }
  const blocked =
    admission !== null && admission.status === "admitted" ? (admission.blocked ?? []) : [];

  // `false` is authoritative and arrives before any socket notices, but only
  // while nothing contradicts it. An open transport is direct evidence that a
  // path exists, and the flag is known to be wrong on VPNs and in webviews, so
  // it is downgraded rather than turned into "you're offline" for a device
  // that is visibly syncing.
  if (browserOnline === false && open === 0) return OFFLINE;

  const noneFailed = disconnected === 0;

  // Blocked relays are a verdict on those relays, not a substitute for the
  // transport state. A dead admitted relay must still read "Can't reach sync";
  // the blocked reasons are appended to that line. Only an open transport, or a
  // set with no failure at all, earns "Partly synced".
  if (relays.length === 0) {
    return blocked.length > 0 ? blockedPartialState(blocked) : UNKNOWN;
  }
  if (blocked.length > 0 && (open > 0 || noneFailed)) {
    return blockedPartialState(blocked);
  }
  if (browserOnline === false && open === relays.length) return DEGRADED_PLATFORM_OFFLINE;
  if (open === relays.length) return ONLINE;

  // Something works and every transport that does not has failed. A transport
  // still connecting is excluded on purpose: it has not failed, and saying
  // "unreachable" about it would be a guess.
  if (open > 0 && disconnected === relays.length - open) return DEGRADED_PARTIAL;
  // Every relay has failed. The platform still claims a network, so the cause
  // cannot be named: this is what a captive portal and a relay outage look
  // like from here, and the copy names neither. Blocked reasons are kept, but
  // they never turn a dead path into "Partly synced".
  if (disconnected === relays.length) {
    return blocked.length > 0 ? blockedUnreachableState(blocked) : DEGRADED_UNREACHABLE;
  }
  // Every remaining relay is still connecting. A first connection to a host
  // that drops packets stays here for a minute or more; claiming a problem
  // before then would be a guess.
  return blocked.length > 0 ? blockedPartialState(blocked) : UNKNOWN;
}

/**
 * How loudly a surface should paint the line. These are the tones the footer,
 * the Settings sheet and the sync status already use, so a surface can pass
 * one straight through.
 *
 * `ok` means nothing here is broken — not that the device is connected. It is
 * the quiet ink tone, and both states that are not a lost connection use it:
 * `offline` (nothing is failing, the device simply has no network) and
 * `platform-offline` (a live socket contradicts the platform's flag).
 *
 * `pending` is the ordinary in-progress tone, for a sync path that is stalled
 * and will resume. This module never returns `error`: a real failure already
 * owns that tone, and precedence keeps it.
 */
export type M1ConnectivityTone = "ok" | "pending";

export interface M1ConnectivityStatusLine {
  /** The short visible label, at the small step next to the sync line. */
  readonly label: string;
  /** A complete sentence for the accessible name and tooltip. */
  readonly detail: string;
  readonly tone: M1ConnectivityTone;
}

/**
 * The quiet line to show, or null when the sync status already says the right
 * thing. An open or as-yet-unknown connection never overrides "Up to date" or
 * "Waiting to sync": this module reports a lost path, not a finished one.
 *
 * Four surfaces read this, and all four follow the precedence above: the
 * footer's status surfaces (`statusLabel` / `statusTone` / `statusDetail` on
 * `M1AccountButton`: accessible description when expanded, compact tone mark
 * and menu header in the collapsed rail), the Settings account line, the
 * Settings data row's storage label, and the colophon's `transcriptLabel`.
 * None of them may print "Waiting to sync" while this returns a line.
 */
export function m1ConnectivityStatusLine(
  state: M1ConnectivityState
): M1ConnectivityStatusLine | null {
  switch (state.status) {
    case "unknown":
    case "online":
      return null;
    case "offline":
      return { label: M1_OFFLINE_LABEL, detail: M1_OFFLINE_DETAIL, tone: "ok" };
    case "local":
      return state.cause === "blocked"
        ? {
            label: M1_SYNC_PAUSED_LABEL,
            detail: m1SyncPausedDetail(state.reason),
            tone: "pending"
          }
        : { label: M1_LOCAL_ONLY_LABEL, detail: M1_LOCAL_ONLY_DETAIL, tone: "ok" };
    case "degraded":
      switch (state.cause) {
        case "platform-offline":
          return {
            label: M1_STILL_CONNECTED_LABEL,
            detail: M1_STILL_CONNECTED_DETAIL,
            tone: "ok"
          };
        case "partial":
          return {
            label: M1_SYNC_PARTIAL_LABEL,
            detail:
              state.blocked !== undefined && state.blocked.length > 0
                ? m1BlockedRelaysDetail(state.blocked)
                : M1_SYNC_PARTIAL_DETAIL,
            tone: "pending"
          };
        case "unreachable":
          return {
            label: M1_SYNC_UNREACHABLE_LABEL,
            detail:
              state.blocked !== undefined && state.blocked.length > 0
                ? `${M1_SYNC_UNREACHABLE_DETAIL} Blocked: ${blockedReasonsText(state.blocked)}.`
                : M1_SYNC_UNREACHABLE_DETAIL,
            tone: "pending"
          };
      }
  }
}

/**
 * Where the browser's own connectivity claim comes from. Injectable so a test
 * can drive it, and so a platform without `navigator.onLine` reads as "no
 * claim" instead of "online".
 */
export interface M1NetworkPort {
  readonly online: () => boolean | null;
  readonly subscribe: (listener: () => void) => () => void;
}

export const BROWSER_NETWORK: M1NetworkPort = {
  online: () =>
    typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
      ? navigator.onLine
      : null,
  subscribe: (listener) => {
    if (typeof window === "undefined") return () => {};
    window.addEventListener("online", listener);
    window.addEventListener("offline", listener);
    return () => {
      window.removeEventListener("online", listener);
      window.removeEventListener("offline", listener);
    };
  }
};

/**
 * The platform's claim is read before anything else and needs no runtime. The
 * runtime opens as soon as the Account Secret is ready, but a cold start may
 * have no transport yet, so requiring one here would answer `unknown` — and say
 * nothing — in exactly the case this module exists for. Only the relay half
 * needs `deps`; with neither, the observation is "the platform says offline,
 * and no transport contradicts it".
 */
function connectivitySnapshot(
  deps: EvoluDeps | null,
  runtime: M1EvoluRuntime | null,
  admission: M1AdmissionLink | null,
  network: M1NetworkPort
): M1ConnectivityState {
  return deriveM1Connectivity({
    browserOnline: network.online(),
    relays:
      deps === null || runtime === null
        ? []
        : relayLinksFromSyncState(
            deps.syncState.get(),
            runtime.evolu.name,
            runtime.evolu.appOwner.id
          ),
    admission
  });
}

export interface M1ConnectivityOptions {
  /** The local owner's relay admission; null when there is no owner yet. */
  readonly admission?: M1AdmissionLink | null;
  /** Injectable for tests; production uses the browser's own claim. */
  readonly network?: M1NetworkPort;
}

/**
 * Subscribes to the browser's connectivity claim and Evolu's relay transports.
 * Both arrive as events, so a reconnect clears the state without a reload. The
 * platform's events are subscribed even before a runtime exists, so a cold
 * offline start clears as soon as the network returns. Admission is a prop
 * rather than a subscription because it already lives in React state.
 */
export function useM1Connectivity(
  deps: EvoluDeps | null,
  runtime: M1EvoluRuntime | null,
  options: M1ConnectivityOptions = {}
): M1ConnectivityState {
  const admission = options.admission ?? null;
  const network = options.network ?? BROWSER_NETWORK;
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribers: Array<() => void> = [];
      if (deps !== null) unsubscribers.push(deps.syncState.subscribe(listener));
      unsubscribers.push(network.subscribe(listener));
      return () => {
        for (const unsubscribe of unsubscribers) unsubscribe();
      };
    },
    [deps, network]
  );
  const getSnapshot = useCallback(
    () => connectivitySnapshot(deps, runtime, admission, network),
    [admission, deps, network, runtime]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
