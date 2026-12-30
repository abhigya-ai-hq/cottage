/**
 * Forces a certificate refresh when the relay path fails.
 *
 * The browser cannot read a relay's 401/403 reason from a WebSocket, and a
 * revoked device, an expired certificate, and a dropped network all look like
 * the same close. So a failure asks the certificate service for a fresh
 * certificate instead of only polling status. The request is throttled, so a
 * relay that keeps failing cannot turn into a mint loop.
 *
 * The throttle belongs to one identity. Switching accounts is not another close
 * of the previous account's relay: the new owner has never asked for a
 * certificate, so it must not inherit the old account's window.
 */

import { useEffect, useRef } from "react";

/** At most one relay-triggered mint per identity per window. */
export const RELAY_CERT_REFRESH_MIN_INTERVAL_MS = 30_000;

export interface RelayCertRecoveryInput {
  /** True while a relay transport is failing or closed. */
  readonly relayFailed: boolean;
  /**
   * The account the failure belongs to. A change discards the throttle, so a
   * second account inside the window still gets its first mint.
   */
  readonly identityKey: string;
  /** Asks the certificate hook for one forced mint. */
  readonly refresh: () => void;
  /** Test seam; production uses `Date.now`. */
  readonly now?: () => number;
  readonly minIntervalMs?: number;
}

interface Throttle {
  readonly identityKey: string;
  readonly at: number;
}

export function useRelayCertRecovery(input: RelayCertRecoveryInput): void {
  const lastRefresh = useRef<Throttle | null>(null);
  const {
    relayFailed,
    identityKey,
    refresh,
    now = Date.now,
    minIntervalMs = RELAY_CERT_REFRESH_MIN_INTERVAL_MS
  } = input;

  useEffect(() => {
    if (!relayFailed) return;
    const at = now();
    const last = lastRefresh.current;
    if (last !== null && last.identityKey === identityKey && at - last.at < minIntervalMs) {
      return;
    }
    lastRefresh.current = { identityKey, at };
    refresh();
  }, [identityKey, minIntervalMs, now, refresh, relayFailed]);
}
