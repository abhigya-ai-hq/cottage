/**
 * Resolves the device certificate before the Evolu runtime is created, and
 * keeps it fresh while the app stays open.
 *
 * `relayUrls` is null only until the first certificate produces a transport.
 * Once there is one, every later resolve keeps it until the certificate it
 * replaces has actually expired: a re-resolve, a second refresh, and a failed
 * mint all leave the running session (and its local history) alone. A withheld
 * transport is also kept while its retry is in flight — the known empty list
 * keeps the local history mounted instead of handing the shell `null`, which
 * would replace the open chat with the startup gate. The one exception is a
 * definitive refusal — a revoked or mismatched device, an unregistered owner,
 * a refused credential — which withholds immediately, because that certificate
 * will not be honoured whatever its `notAfter` says. An unregistered owner is
 * not definitive while relay registration is still pending: that refusal is held
 * quietly and retried once admission settles.
 *
 * A certificate is refreshed at `expiresAt - 10 min`, on a relay failure, and
 * when the page becomes visible with a due certificate. Deadlines are anchored
 * to the service's clock whenever a mint reported it, so a device clock that is
 * hours off can neither make every mint look due (a mint loop) nor let an
 * expired certificate keep dialing.
 *
 * A failed mint is retried on a bounded schedule: never sooner than
 * `DEVICE_CERT_RETRY_BACKOFF_MS`, and never later than the certificate it is
 * replacing expires. The timer only arms for a positive delay, so a mint that
 * fails in a millisecond cannot spin the event loop. A visibility wake is not a
 * way around that backoff, except when the transport is withheld: then there is
 * no timer and no live session, and returning to the tab after fixing the cause
 * (removing a device, signing in again) is the only way back.
 *
 * Each mint attempt is bounded by `DEVICE_CERT_MINT_TIMEOUT_MS`, and at most two
 * run (one corrected retry after a `clock_skew` refusal), so a hung service
 * cannot hold local history closed for longer than that. Reading the cached
 * record and loading or creating the device key are local storage reads and are
 * deliberately outside that bound.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { DeviceCertError, type DeviceCertErrorCode, type DeviceCertPort } from "@/ports/deviceCert";
import {
  createDeviceCertStore,
  ensureDeviceCert,
  DEVICE_CERT_REFRESH_SKEW_SECONDS,
  type DeviceCertRecord,
  type DeviceCertValueStore
} from "./deviceCert";
import { buildRelayUrl } from "./deviceCertUrl";

export interface DeviceCertState {
  readonly status: "idle" | "resolving" | "refreshing" | "ready" | "error";
  readonly ownerId: string | null;
  /** Transport URLs; null means no transport yet, empty means none. */
  readonly relayUrls: readonly string[] | null;
  readonly record: DeviceCertRecord | null;
  readonly enforced: boolean;
  readonly withheld: boolean;
  /** Why the transport was withheld; a typed code or `enforced`. */
  readonly reason: string | null;
  /** Set only when the transport was withheld. */
  readonly error: DeviceCertError | null;
  /** Why the last refresh failed, when the transport it replaces is still live. */
  readonly lastRefreshError: DeviceCertError | null;
  /** Local-clock ms of the next scheduled attempt; null when none is armed. */
  readonly nextAttemptAt: number | null;
}

export interface UseDeviceCertResult extends DeviceCertState {
  /** Forces one certificate mint, keeping a still-valid transport in place. */
  readonly refresh: () => void;
}

const IDLE: DeviceCertState = {
  status: "idle",
  ownerId: null,
  relayUrls: null,
  record: null,
  enforced: false,
  withheld: false,
  reason: null,
  error: null,
  lastRefreshError: null,
  nextAttemptAt: null
};

/**
 * One identity for "no certified relay". The shell keys its runtime effect on
 * the transport array's identity, so a retry that still has no transport must
 * hand back the same list instead of tearing down and reopening local history.
 */
const NO_RELAY_URLS: readonly string[] = [];

/** Quiet withheld reason for a refusal raced with pending owner registration. */
const OWNER_REGISTRATION_PENDING_REASON = "owner-registration-pending";

/** A failed mint is retried no sooner than this, however fast it failed. */
export const DEVICE_CERT_RETRY_BACKOFF_MS = 60_000;

/**
 * A freshly minted certificate that already looks due — a short lifetime, or a
 * clock the service disagreed with — still gets this long before the next mint.
 * Without it, "success, but still due" would be the same 0 ms loop as a failure.
 */
export const DEVICE_CERT_MIN_REFRESH_DELAY_MS = 60_000;

const TRANSIENT_CODES: readonly DeviceCertErrorCode[] = [
  "network",
  "rate-limited",
  "server-error",
  "timeout"
];

/**
 * A refusal that says this device may not hold a certificate at all. Keeping
 * the live transport would contradict it: the relays reject the certificate,
 * and the shell must show the removal surface instead of a working session.
 */
const DEFINITIVE_CODES: readonly DeviceCertErrorCode[] = [
  "device_revoked",
  "device-owner-mismatch",
  "owner-not-registered",
  "invalid-credential",
  "unauthorized"
];

/**
 * Decides the transport after a certificate failure. Transient failures fall
 * back only when enforcement is known to be off; everything else withholds.
 */
export function deviceCertTransportDecision(input: {
  readonly error: DeviceCertError;
  readonly relayWsUrls: readonly string[];
  readonly enforced: boolean;
}): { readonly relayUrls: readonly string[]; readonly withheld: boolean; readonly reason: string } {
  if (!TRANSIENT_CODES.includes(input.error.code)) {
    return { relayUrls: NO_RELAY_URLS, withheld: true, reason: input.error.code };
  }
  if (input.enforced) return { relayUrls: NO_RELAY_URLS, withheld: true, reason: "enforced" };
  // The caller's list is already stable, so hand it back unchanged instead of
  // copying it: the shell keys the runtime on this array's identity.
  return { relayUrls: input.relayWsUrls, withheld: false, reason: "" };
}

export interface UseDeviceCertInput {
  readonly userId: string | null;
  readonly ownerId: string | null;
  readonly accountSecret: Uint8Array | null;
  readonly relayWsUrls: readonly string[];
  readonly createValues: () => DeviceCertValueStore;
  readonly port: DeviceCertPort | null;
  readonly now?: () => Date;
  readonly replaceInvalidDeviceKey?: boolean;
  /** Test seam for the refresh clock; production uses 10 minutes. */
  readonly refreshSkewMs?: number;
  /**
   * True while the owner's relay admission is still checking or registering.
   * An `owner-not-registered` refusal in that window is a race with
   * registration, not a terminal verdict, so it is withheld without a notice
   * and retried once admission settles.
   */
  readonly ownerRegistrationPending?: boolean;
}

const systemNow = (): Date => new Date();

function nowMs(now: () => Date): number {
  return now().getTime();
}

/** `notAfter` on the local clock: server-anchored when the mint observed it. */
function expiresAtMs(record: DeviceCertRecord | null): number | null {
  if (record === null) return null;
  return record.expiresAtMs ?? record.notAfter * 1000;
}

/**
 * When to refresh a certificate. A due-but-still-valid certificate is handed to
 * the timer; one that already looks due waits the backstop instead of 0 ms.
 */
function nextRefreshAt(record: DeviceCertRecord, now: number, skewMs: number): number {
  const due = (record.expiresAtMs ?? record.notAfter * 1000) - skewMs;
  return due > now ? due : now + DEVICE_CERT_MIN_REFRESH_DELAY_MS;
}

/** The last transport that reached `ready`, kept to survive a failed refresh. */
interface ReadySnapshot {
  readonly ownerId: string;
  readonly relayUrls: readonly string[];
  readonly record: DeviceCertRecord;
  readonly enforced: boolean;
}

export function useDeviceCert(input: UseDeviceCertInput): UseDeviceCertResult {
  const [state, setState] = useState<DeviceCertState>(IDLE);
  /**
   * Mirrors `state` synchronously for timers and event handlers. Every write
   * goes through `commit`, so the ref never waits for a render (and no write
   * happens during one).
   */
  const stateRef = useRef<DeviceCertState>(IDLE);
  const registrationPendingRef = useRef(input.ownerRegistrationPending === true);
  registrationPendingRef.current = input.ownerRegistrationPending === true;
  const previousRegistrationPending = useRef(input.ownerRegistrationPending === true);
  const lastReady = useRef<ReadySnapshot | null>(null);
  /** Attempts in flight; `refresh` is a no-op while any is running. */
  const inFlight = useRef(0);
  /** The refresh request already applied, so a re-run does not mint again. */
  const consumedNonce = useRef<{ readonly key: string; readonly nonce: number }>({
    key: "",
    nonce: 0
  });

  const commit = useCallback((next: DeviceCertState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const nowFn = input.now ?? systemNow;
  const skewMs = input.refreshSkewMs ?? DEVICE_CERT_REFRESH_SKEW_SECONDS * 1000;
  const identityKey = `${input.userId ?? ""}:${input.ownerId ?? ""}`;
  // A refresh request is scoped to the identity it was made for: a new owner
  // must resolve normally rather than inherit a forced mint.
  const [refreshRequest, setRefreshRequest] = useState<{
    readonly key: string;
    readonly nonce: number;
  } | null>(null);
  const refresh = useCallback(() => {
    // One mint at a time. A second request while one is in flight used to
    // cancel it and resolve again from scratch, which hid a live transport.
    if (inFlight.current > 0) return;
    setRefreshRequest((current) => ({
      key: identityKey,
      nonce: current !== null && current.key === identityKey ? current.nonce + 1 : 1
    }));
  }, [identityKey]);
  /**
   * What the current `relayUrls` array was built from. The shell recreates the
   * runtime when that array changes identity, so a refresh that returns the
   * same certificate over the same relay bases must hand back the same array
   * instead of disposing and reopening the database for nothing.
   */
  const builtFrom = useRef<{ readonly key: string; readonly urls: readonly string[] } | null>(null);

  useEffect(() => {
    const { port, userId, ownerId, accountSecret, relayWsUrls, createValues } = input;
    if (port === null) {
      // No certificate transport means no certified relay. Never dial plain.
      lastReady.current = null;
      builtFrom.current = null;
      commit({ ...IDLE, ownerId, relayUrls: NO_RELAY_URLS, withheld: true, reason: "unavailable" });
      return;
    }
    if (userId === null || ownerId === null || accountSecret === null) {
      lastReady.current = null;
      builtFrom.current = null;
      commit(IDLE);
      return;
    }
    if (relayWsUrls.length === 0) {
      lastReady.current = null;
      builtFrom.current = null;
      commit({ ...IDLE, ownerId, relayUrls: NO_RELAY_URLS });
      return;
    }
    // Consumed once, per identity: a later dependency change must not mint again
    // because of a request that already ran, and a new owner's nonce starts over.
    const forceRefresh =
      refreshRequest !== null &&
      refreshRequest.key === identityKey &&
      (consumedNonce.current.key !== identityKey ||
        refreshRequest.nonce > consumedNonce.current.nonce);
    if (forceRefresh) {
      consumedNonce.current = { key: identityKey, nonce: refreshRequest.nonce };
    }

    const registrationPendingAtStart = registrationPendingRef.current;
    const snapshot = stateRef.current;
    // Keep a live or withheld transport on screen while the new certificate
    // is in flight; `relayUrls: null` would dispose the runtime and hide local
    // history for the duration of the mint. A state resolved for another owner
    // is never reused.
    const preserved =
      snapshot.ownerId === ownerId &&
      snapshot.relayUrls !== null &&
      (snapshot.status === "ready" ||
        snapshot.status === "refreshing" ||
        snapshot.status === "error");
    commit(
      preserved ? { ...snapshot, status: "refreshing" } : { ...IDLE, status: "resolving", ownerId }
    );

    const values = createValues();
    const replaceInvalid = input.replaceInvalidDeviceKey === true;
    inFlight.current += 1;
    let cancelled = false;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      inFlight.current = Math.max(0, inFlight.current - 1);
    };
    void (async () => {
      let cached: DeviceCertRecord | null = null;
      try {
        cached = await createDeviceCertStore(values, userId)
          .load()
          .catch(() => null);
        if (cancelled) return;
        const enforced = cached?.enforced === true || lastReady.current?.enforced === true;
        if (!preserved && stateRef.current.status === "resolving") {
          commit({ ...stateRef.current, enforced });
        }
        const record = await ensureDeviceCert({
          userId,
          ownerId,
          accountSecret,
          values,
          port,
          ...(input.now === undefined ? {} : { now: input.now }),
          ...(replaceInvalid ? { replaceInvalidDeviceKey: true } : {}),
          ...(forceRefresh ? { forceRefresh: true } : {})
        });
        if (cancelled) return;
        const transportKey = `${record.cert}\u0000${relayWsUrls.join("\u0000")}`;
        const reusable = builtFrom.current;
        if (reusable !== null && reusable.key === transportKey) {
          // Same certificate over the same bases: keep the existing transport
          // array so the runtime is not recreated, and only clear the
          // in-flight/error flags.
          const current = stateRef.current;
          lastReady.current = {
            ownerId,
            relayUrls: reusable.urls,
            record,
            enforced: record.enforced
          };
          commit(
            current.status === "ready" &&
              current.error === null &&
              current.ownerId === ownerId &&
              current.relayUrls === reusable.urls
              ? current
              : {
                  status: "ready",
                  ownerId,
                  relayUrls: reusable.urls,
                  record,
                  enforced: record.enforced,
                  withheld: false,
                  reason: null,
                  error: null,
                  lastRefreshError: null,
                  nextAttemptAt: nextRefreshAt(record, nowMs(nowFn), skewMs)
                }
          );
          return;
        }
        const relayUrls: string[] = [];
        for (const url of relayWsUrls) {
          try {
            relayUrls.push(buildRelayUrl(url, record.cert));
          } catch {
            // A malformed base drops only that relay.
          }
        }
        if (relayUrls.length === 0) {
          builtFrom.current = null;
          lastReady.current = null;
          commit({
            status: "error",
            ownerId,
            relayUrls: NO_RELAY_URLS,
            record,
            enforced: record.enforced,
            withheld: true,
            reason: "invalid",
            error: new DeviceCertError("invalid"),
            lastRefreshError: null,
            nextAttemptAt: nowMs(nowFn) + DEVICE_CERT_RETRY_BACKOFF_MS
          });
          return;
        }
        builtFrom.current = { key: transportKey, urls: relayUrls };
        lastReady.current = {
          ownerId,
          relayUrls,
          record,
          enforced: record.enforced
        };
        commit({
          status: "ready",
          ownerId,
          relayUrls,
          record,
          enforced: record.enforced,
          withheld: false,
          reason: null,
          error: null,
          lastRefreshError: null,
          nextAttemptAt: nextRefreshAt(record, nowMs(nowFn), skewMs)
        });
      } catch (error) {
        if (cancelled) return;
        const failure =
          error instanceof DeviceCertError ? error : new DeviceCertError("unavailable");
        const now = nowMs(nowFn);
        const previous = lastReady.current;
        const previousExpiry = expiresAtMs(previous?.record ?? null);
        // A failed refresh is not a lost session while the certificate it
        // replaces has time left — unless the refusal is definitive.
        if (
          previous !== null &&
          previous.ownerId === ownerId &&
          previous.relayUrls.length > 0 &&
          !DEFINITIVE_CODES.includes(failure.code) &&
          previousExpiry !== null &&
          previousExpiry > now
        ) {
          const retryAt = Math.min(now + DEVICE_CERT_RETRY_BACKOFF_MS, previousExpiry);
          commit({
            status: "ready",
            ownerId,
            relayUrls: previous.relayUrls,
            record: previous.record,
            enforced: previous.enforced,
            withheld: false,
            reason: null,
            error: null,
            lastRefreshError: failure,
            // Positive by construction: the branch requires `previousExpiry > now`.
            nextAttemptAt: retryAt
          });
          return;
        }
        const enforced = cached?.enforced === true || previous?.enforced === true;
        if (
          failure.code === "owner-not-registered" &&
          (registrationPendingAtStart || registrationPendingRef.current)
        ) {
          lastReady.current = null;
          builtFrom.current = null;
          const decision = deviceCertTransportDecision({ error: failure, relayWsUrls, enforced });
          commit({
            status: "error",
            ownerId,
            relayUrls: decision.relayUrls,
            record: cached,
            enforced,
            withheld: decision.withheld,
            // Quiet until admission settles; the refusal may predate registration.
            reason: OWNER_REGISTRATION_PENDING_REASON,
            error: null,
            lastRefreshError: null,
            nextAttemptAt: now + DEVICE_CERT_RETRY_BACKOFF_MS
          });
          return;
        }
        lastReady.current = null;
        builtFrom.current = null;
        const decision = deviceCertTransportDecision({ error: failure, relayWsUrls, enforced });
        commit({
          status: "error",
          ownerId,
          relayUrls: decision.relayUrls,
          record: cached,
          enforced,
          withheld: decision.withheld,
          reason: decision.reason,
          error: failure,
          lastRefreshError: null,
          nextAttemptAt: now + DEVICE_CERT_RETRY_BACKOFF_MS
        });
      } finally {
        settle();
      }
    })();
    return () => {
      cancelled = true;
      settle();
    };
  }, [
    commit,
    input.accountSecret,
    input.createValues,
    input.now,
    input.ownerId,
    input.port,
    input.relayWsUrls,
    input.replaceInvalidDeviceKey,
    input.userId,
    identityKey,
    nowFn,
    refreshRequest,
    skewMs
  ]);

  // A held owner-not-registered refusal heals as soon as admission settles:
  // either it was quiet, or a real refusal before this admission check is now
  // worth one retry against the newly registered owner. The visible error is
  // not retried on every render, so a genuinely unregistered owner stays put.
  useEffect(() => {
    const pending = input.ownerRegistrationPending === true;
    const settled = previousRegistrationPending.current && !pending;
    previousRegistrationPending.current = pending;
    if (pending) return;
    const snapshot = stateRef.current;
    if (snapshot.ownerId !== input.ownerId) return;
    const awaitingRegistration =
      snapshot.error === null && snapshot.reason === OWNER_REGISTRATION_PENDING_REASON;
    const ownerRefusal = snapshot.error?.code === "owner-not-registered";
    if (awaitingRegistration || (settled && ownerRefusal)) refresh();
  }, [
    input.ownerId,
    input.ownerRegistrationPending,
    refresh,
    state.error,
    state.ownerId,
    state.reason
  ]);

  // Refresh ahead of expiry while the app stays open. A machine that slept
  // through the deadline refreshes as soon as its timer fires again. The timer
  // only arms for a positive delay: an attempt that is already due is never
  // re-armed at 0 ms, which is what turned a fast failure into a mint loop.
  useEffect(() => {
    if (state.ownerId === null) return;
    if (state.status !== "ready" && state.status !== "refreshing") return;
    if (state.nextAttemptAt === null) return;
    const delay = state.nextAttemptAt - nowMs(nowFn);
    if (delay <= 0) return;
    const timer = setTimeout(refresh, delay);
    return () => clearTimeout(timer);
  }, [nowFn, refresh, state.nextAttemptAt, state.ownerId, state.status]);

  // A backgrounded app can pass `notAfter` without running its timer. Returning
  // to the foreground asks for a new certificate before the first sync — but
  // only once the retry backoff has elapsed, so a wake cannot restore the loop.
  // A withheld transport retries too, regardless of the backoff: the devices
  // screen opened from the cap notice is another tab, so the way back is this
  // event, not a poll, and there is no live session for the wait to protect.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisible = (): void => {
      if (document.visibilityState !== "visible") return;
      const snapshot = stateRef.current;
      if (snapshot.ownerId === null || snapshot.status === "idle") return;
      if (snapshot.withheld) {
        refresh();
        return;
      }
      const now = nowMs(nowFn);
      if (snapshot.nextAttemptAt !== null && snapshot.nextAttemptAt > now) return;
      const record = lastReady.current?.record ?? snapshot.record;
      const expiry = expiresAtMs(record);
      if (expiry !== null && expiry - skewMs > now) return;
      refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [nowFn, refresh, skewMs]);

  return { ...state, refresh };
}
