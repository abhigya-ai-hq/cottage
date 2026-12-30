import { useEffect, useRef, useState } from "react";
import type { M1Evolu } from "./evoluSchema";
import { allDevicesQuery } from "./evoluSchema";
import {
  DeviceCredentialError,
  appendCurrentDevice,
  summarizeDeviceRows,
  verifyDeviceRows,
  type DeviceKeyRecord,
  type DeviceKeyValueStore,
  type DeviceRowIdentity,
  type DeviceVerification
} from "./device";
import {
  loadDeviceBaseline,
  reviewDeviceBaseline,
  saveDeviceBaseline,
  type DeviceBaseline,
  type LinkedDevice
} from "./deviceBaseline";

export interface DeviceCredentialsState {
  readonly status: "idle" | "loading" | "ready" | "error";
  /** Account this state belongs to; null before a read resolves. */
  readonly userId: string | null;
  readonly localDeviceId: string | null;
  readonly verification: DeviceVerification | null;
  readonly error: string | null;
  /**
   * Verified devices first seen after this install started accounting for the
   * device table. Appended once per id; the caller renders them as a one-time
   * notice. Persisted to the baseline immediately, so a reload does not repeat
   * them.
   */
  readonly newDevices: readonly LinkedDevice[];
  /** Ids whose credential did not verify on the latest read. */
  readonly unverifiedDeviceIds: readonly string[];
  /** Raw unverified row count, before ids are deduped for the signature. */
  readonly unverifiedCount: number;
}

const IDLE: DeviceCredentialsState = {
  status: "idle",
  userId: null,
  localDeviceId: null,
  verification: null,
  error: null,
  newDevices: [],
  unverifiedDeviceIds: [],
  unverifiedCount: 0
};

function deviceErrorText(error: unknown): string {
  if (error instanceof DeviceCredentialError) return error.message;
  return "Device identity could not be loaded or verified.";
}

/** Ensures this install's row and verifies every device row on load and sync. */
export function useDeviceCredentials(input: {
  readonly evolu: M1Evolu | null;
  readonly authUserId: string | null;
  readonly accountSecret: Uint8Array | null;
  readonly createStore: () => DeviceKeyValueStore;
  readonly now?: () => Date;
  /** A linked workspace may replace a stale install key that no longer verifies. */
  readonly replaceInvalidDeviceKey?: boolean;
  /** Bumped when a fresher self-label (the native device model) is available. */
  readonly refreshLabelVersion?: number;
  /** Account-scoped machine id and native platform for this install's row. */
  readonly identity?: DeviceRowIdentity | null;
}): DeviceCredentialsState {
  const [state, setState] = useState<DeviceCredentialsState>(IDLE);
  // The main effect starts once per account. Async identity can arrive later,
  // so the latest value is read through a ref and a separate effect refreshes
  // the existing row when it changes.
  const identityRef = useRef<DeviceRowIdentity | null>(input.identity ?? null);
  identityRef.current = input.identity ?? null;

  useEffect(() => {
    if (input.evolu === null || input.authUserId === null || input.accountSecret === null) {
      setState(IDLE);
      return;
    }
    // A new account (or a new secret) must not inherit the previous account's
    // device names or notices while the first refresh is in flight.
    setState(IDLE);
    const evolu = input.evolu;
    const authUserId = input.authUserId;
    const accountSecret = input.accountSecret;
    const now = input.now;
    const replaceInvalid = input.replaceInvalidDeviceKey === true;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    let local: DeviceKeyRecord | null = null;
    let appendPromise: Promise<DeviceKeyRecord> | null = null;
    // Baseline state is effect-scoped: an account switch starts a new ledger,
    // and neither the set nor the notices can leak into the next account.
    let baseline: DeviceBaseline | null = null;
    let baselineLoaded = false;
    const noticed = new Map<string, LinkedDevice>();

    const refresh = async (): Promise<void> => {
      if (cancelled) return;
      setState((current) =>
        current.status === "ready" ? current : { ...IDLE, status: "loading" }
      );
      try {
        if (local === null) {
          // Single-flight: concurrent refreshes share one append, so they cannot
          // insert the same device row twice.
          const identity = identityRef.current;
          appendPromise ??= appendCurrentDevice({
            evolu,
            userId: authUserId,
            accountSecret,
            store: input.createStore(),
            replaceInvalid,
            ...(identity === null ? {} : { identity }),
            ...(now === undefined ? {} : { now })
          });
          try {
            local = await appendPromise;
          } finally {
            appendPromise = null;
          }
        }
        if (!baselineLoaded) {
          baseline = await loadDeviceBaseline(input.createStore(), authUserId);
          baselineLoaded = true;
        }
        const rows = await evolu.loadQuery(allDevicesQuery);
        if (cancelled) return;

        // The ledger only ever tracks verified ids. A row that fails
        // verification is reported separately and never becomes "known", so a
        // tampered row cannot use the baseline to disappear.
        const entries = summarizeDeviceRows(rows, {
          authUserId,
          accountSecret,
          localDeviceId: local.deviceId
        });
        const review = reviewDeviceBaseline({
          baseline,
          userId: authUserId,
          entries,
          localDeviceId: local.deviceId,
          now: now?.() ?? new Date()
        });
        baseline = review.baseline;
        if (review.changed) {
          // The ledger is only a detection aid; a failed write must not turn
          // the device list into an error. It would re-notify on the next open.
          try {
            await saveDeviceBaseline(input.createStore(), review.baseline);
          } catch {
            // Keep the in-memory ledger so this session does not repeat itself.
          }
        }
        for (const device of review.newDevices) {
          if (!noticed.has(device.deviceId)) noticed.set(device.deviceId, device);
        }
        if (cancelled) return;
        setState({
          status: "ready",
          userId: authUserId,
          localDeviceId: local.deviceId,
          verification: verifyDeviceRows(rows, authUserId, accountSecret),
          error: null,
          newDevices: [...noticed.values()],
          unverifiedDeviceIds: review.unverifiedDeviceIds,
          unverifiedCount: review.unverifiedCount
        });
      } catch (error) {
        if (cancelled) return;
        setState({
          status: "error",
          userId: authUserId,
          localDeviceId: local?.deviceId ?? null,
          verification: null,
          error: deviceErrorText(error),
          newDevices: [...noticed.values()],
          unverifiedDeviceIds: [],
          unverifiedCount: 0
        });
      }
    };

    if (typeof evolu.subscribeQuery === "function") {
      unsubscribe = evolu.subscribeQuery(allDevicesQuery)(() => {
        void refresh();
      });
    }
    void refresh();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [
    input.accountSecret,
    input.authUserId,
    input.createStore,
    input.evolu,
    input.now,
    input.replaceInvalidDeviceKey
  ]);

  const refreshLabelVersion = input.refreshLabelVersion ?? 0;
  const localDeviceId = state.localDeviceId;
  const identityMachineId = input.identity?.machineId?.trim() ?? "";
  const identityPlatform = input.identity?.platform?.trim() ?? "";
  const refreshSnapshotRef = useRef({
    version: refreshLabelVersion,
    machineId: identityMachineId,
    platform: identityPlatform
  });
  useEffect(() => {
    const previous = refreshSnapshotRef.current;
    const changed =
      refreshLabelVersion !== previous.version ||
      identityMachineId !== previous.machineId ||
      identityPlatform !== previous.platform;
    if (!changed) return;
    // Wait for the initial append to finish before refreshing the label or
    // identity, so two creates can never race on a device's first launch.
    if (localDeviceId === null) return;
    if (input.evolu === null || input.authUserId === null || input.accountSecret === null) return;
    refreshSnapshotRef.current = {
      version: refreshLabelVersion,
      machineId: identityMachineId,
      platform: identityPlatform
    };
    const identity = identityRef.current;
    void appendCurrentDevice({
      evolu: input.evolu,
      userId: input.authUserId,
      accountSecret: input.accountSecret,
      store: input.createStore(),
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(identity === null ? {} : { identity })
    }).catch(() => {
      // The label is a display hint; the next launch refreshes it again.
    });
  }, [
    localDeviceId,
    refreshLabelVersion,
    identityMachineId,
    identityPlatform,
    input.accountSecret,
    input.authUserId,
    input.createStore,
    input.evolu,
    input.now
  ]);

  return state;
}
