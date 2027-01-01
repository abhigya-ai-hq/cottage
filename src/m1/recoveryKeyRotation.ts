/**
 * Recovery-key rotation.
 *
 * Rotation re-wraps the same Account Secret under a new recovery key. The
 * Account Secret never changes, so the Evolu owner, the relay registration and
 * the running runtime keep working; history is never re-encrypted and the
 * current session has no downtime.
 *
 * The locator is HKDF(recovery key), so a new key is a new locator. Rotation is
 * a move between locators, not a new version at the old one: the new envelope
 * is a version-1 envelope at the new locator, and the old key stops working
 * only when the old locator has no envelope left.
 *
 * The ordering is the safety argument, and it is deliberate:
 *
 *   prepare  generate a key, seal the same Account Secret, PUT the new
 *            envelope to every configured service, read it back, open it with
 *            the new key and compare the Account Secret. Nothing else changes;
 *            the old recovery key works throughout.
 *
 *   confirm  only after the user confirms the new key is saved: move the local
 *            record to the new locator and version, then DELETE the old
 *            envelope and require every configured service to answer 404 for
 *            it. A successful rotation is reported only after that read-back,
 *            so "both keys work" is never reported as success.
 *
 *   cancel   remove the unconfirmed new envelope. The old envelope and the
 *            local record are never touched, so the old key still works.
 *
 * Every failure before the DELETE leaves the old recovery key working. The one
 * state that is not a success and not a rollback is a failed invalidation: the
 * new key is live and the old one may still be. That is surfaced as
 * `old-key-not-invalidated` with the services that still hold it, and
 * `retryInvalidation` finishes the job without another key ceremony. The record
 * carries the retired locator until that read-back succeeds, so a restart can
 * resume the invalidation instead of orphaning a live key.
 *
 * A partial replication blocks the DELETE. A 2xx PUT is not proof the envelope
 * is stored, so `prepare` and `retryReplication` derive replication from the
 * read-back, and `confirm` refuses while any configured service is missing the
 * verified envelope. Leaving a leaked key valid is not made safe by a new key
 * that only one replica can open.
 *
 * This module never logs, never stores the recovery key, and never puts it in a
 * request or a URL: only the locator and the sealed bytes leave the device. The
 * encoded key is exposed once for the reveal ceremony and cleared by confirm or
 * cancel.
 */

import {
  ENVELOPE_VERSION,
  assertAccountSecret,
  deriveLocator,
  encodeRecoveryKey,
  generateRecoveryKey,
  openEnvelope,
  sealEnvelope,
  toBase64Url,
  type RandomBytes
} from "./accountSecret";
import type { AccountSecretRecord, AccountSecretStore } from "./accountSecretStore";
import type { EnvelopeCandidate, EnvelopeClient } from "./envelopeClient";

export type RecoveryKeyRotationErrorCode =
  | "invalid-account-secret"
  | "no-envelope"
  | "account-secret-mismatch"
  | "key-collision"
  | "confirmation-required"
  | "state"
  | "prepare-failed"
  | "verification-failed"
  | "record-changed"
  | "local-write-failed"
  | "old-key-not-invalidated"
  | "replication-incomplete"
  | "replication-failed"
  | "pending-invalidation";

export interface RecoveryKeyRotationErrorOptions {
  readonly cause?: unknown;
  /** Services that still serve the relevant envelope, when known. */
  readonly remainingBases?: readonly string[];
}

export class RecoveryKeyRotationError extends Error {
  readonly code: RecoveryKeyRotationErrorCode;
  readonly cause: unknown;
  readonly remainingBases: readonly string[];

  constructor(
    code: RecoveryKeyRotationErrorCode,
    message: string,
    options: RecoveryKeyRotationErrorOptions = {}
  ) {
    super(message);
    this.name = "RecoveryKeyRotationError";
    this.code = code;
    this.cause = options.cause;
    this.remainingBases = options.remainingBases ?? [];
  }
}

/**
 * `prepared` is the only state in which the user has seen a new key that has
 * not replaced the old one. `incomplete` means the local record already points
 * at the new envelope and the old envelope could not be confirmed removed.
 */
export type RotationState =
  | "prepared"
  | "confirming"
  | "incomplete"
  | "committed"
  | "cancelling"
  | "cancelled"
  | "failed";

export interface PrepareRotationInput {
  /** The in-memory Account Secret. It is read, never mutated or replaced. */
  readonly accountSecret: Uint8Array;
  /** The stored record for this account. It must carry an envelope locator. */
  readonly record: AccountSecretRecord;
  readonly store: AccountSecretStore;
  readonly envelopeClient: EnvelopeClient;
  /** Optional scope supplied by the workspace layer; overrides the record's scope. */
  readonly envelopeScope?: string;
  /** Injected for deterministic tests. Production uses the platform CSPRNG. */
  readonly randomBytes?: RandomBytes;
}

export interface ConfirmRotationOptions {
  /**
   * The explicit "I saved it" confirmation. Rotation refuses to invalidate the
   * old key without it, so no code path can commit before the user says so.
   */
  readonly confirmedSaved: boolean;
}

export interface RotationOutcome {
  readonly locator: string;
  readonly envelopeVersion: number;
  /** The old locator, now confirmed to have no envelope. */
  readonly retiredLocator: string;
  readonly replicatedEverywhere: boolean;
  readonly pendingBases: readonly string[];
}

export interface CancelRotationOutcome {
  /** True when the unconfirmed new envelope is confirmed gone from every service. */
  readonly removedNewEnvelope: boolean;
  /** Services that still serve the unconfirmed new envelope, when known. */
  readonly remainingBases: readonly string[];
}

export interface ResumeInvalidationInput {
  readonly store: AccountSecretStore;
  readonly envelopeClient: EnvelopeClient;
}

export type ResumeInvalidationResult =
  | { readonly status: "none" }
  | { readonly status: "invalidated"; readonly retiredLocator: string };

export interface PreparedRotation {
  /** Encoded recovery key, shown once. Empty after confirm or cancel. */
  readonly recoveryKey: string;
  readonly locator: string;
  readonly envelopeVersion: number;
  readonly replicatedEverywhere: boolean;
  readonly pendingBases: readonly string[];
  readonly state: RotationState;
  confirm(options: ConfirmRotationOptions): Promise<RotationOutcome>;
  /** Finishes invalidation after `old-key-not-invalidated`. */
  retryInvalidation(): Promise<RotationOutcome>;
  /** Copies the new envelope to services that missed it. */
  retryReplication(): Promise<{
    readonly replicatedEverywhere: boolean;
    readonly pendingBases: readonly string[];
  }>;
  /** Abandons the rotation and removes the unconfirmed new envelope. */
  cancel(): Promise<CancelRotationOutcome>;
  toJSON(): unknown;
  toString(): string;
}

const INCOMPLETE_MESSAGE =
  "The new recovery key is active, but the envelope service did not confirm that the old one was removed.";

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

/** Best-effort report of which services still serve the envelope at `locator`. */
async function remainingEnvelopes(
  client: EnvelopeClient,
  locator: string
): Promise<{ readonly known: boolean; readonly bases: readonly string[] }> {
  try {
    const remaining = await client.getCandidates(locator);
    return { known: true, bases: remaining.map((candidate) => candidate.base) };
  } catch {
    // Unreachable or unknown: do not claim the envelope is gone.
    return { known: false, bases: [] };
  }
}

/** Best-effort removal of the unconfirmed envelope at `locator`. */
async function discardEnvelope(
  client: EnvelopeClient,
  locator: string
): Promise<CancelRotationOutcome> {
  try {
    await client.delete(locator);
  } catch {
    // A failed delete is retried by asking what is still there.
  }
  const remaining = await remainingEnvelopes(client, locator);
  return {
    removedNewEnvelope: remaining.known && remaining.bases.length === 0,
    remainingBases: remaining.bases
  };
}

function stateError(): RecoveryKeyRotationError {
  return new RecoveryKeyRotationError(
    "state",
    "This recovery-key rotation is no longer open. Start a new rotation."
  );
}

function busyError(): RecoveryKeyRotationError {
  return new RecoveryKeyRotationError(
    "state",
    "This recovery-key rotation is already running another step. Wait for it to finish."
  );
}

/**
 * Removes the envelope at a retired locator and requires every configured
 * service to answer 404 for it. A 2xx DELETE is only a request; the read-back is
 * the proof.
 */
async function invalidateEnvelope(client: EnvelopeClient, locator: string): Promise<void> {
  try {
    await client.delete(locator);
  } catch (cause) {
    const remaining = await remainingEnvelopes(client, locator);
    throw new RecoveryKeyRotationError("old-key-not-invalidated", INCOMPLETE_MESSAGE, {
      cause,
      remainingBases: remaining.bases
    });
  }
  let candidates: EnvelopeCandidate[];
  try {
    candidates = await client.getCandidates(locator);
  } catch (cause) {
    throw new RecoveryKeyRotationError("old-key-not-invalidated", INCOMPLETE_MESSAGE, {
      cause
    });
  }
  if (candidates.length > 0) {
    throw new RecoveryKeyRotationError("old-key-not-invalidated", INCOMPLETE_MESSAGE, {
      remainingBases: candidates.map((candidate) => candidate.base)
    });
  }
}

/** Configured services that did not return the verified envelope at `version`. */
function missingBases(
  client: EnvelopeClient,
  candidates: readonly EnvelopeCandidate[],
  version: number
): readonly string[] {
  const present = new Set(
    candidates
      .filter((candidate) => candidate.version === version)
      .map((candidate) => candidate.base)
  );
  return client.bases.filter((base) => !present.has(base));
}

/**
 * Clears a pending retirement marker after its read-back succeeded. A failure
 * leaves the marker in place, which only makes the next start repeat a DELETE
 * that is already confirmed; it never turns success into failure.
 */
async function clearRetiredLocator(
  store: AccountSecretStore,
  expectedLocator: string | null,
  expectedRetired: string
): Promise<void> {
  try {
    const current = await store.load();
    if (
      current !== null &&
      current.locator === expectedLocator &&
      current.retiredLocator === expectedRetired
    ) {
      await store.save({ ...current, retiredLocator: null });
    }
  } catch {
    // The envelope is confirmed gone. Re-checking it on the next start is safe.
  }
}

/**
 * Finishes an invalidation that a previous session left pending. Call this when
 * the stored record is loaded: an incomplete rotation has already moved the
 * record to the new locator, so the old envelope is the only thing left to
 * retire. It throws `old-key-not-invalidated` when the services still serve it;
 * the marker stays on the record and the next start retries.
 */
export async function resumeRecoveryKeyRotationInvalidation(
  input: ResumeInvalidationInput
): Promise<ResumeInvalidationResult> {
  const record = await input.store.load();
  const retiredLocator = record?.retiredLocator ?? null;
  if (record === null || retiredLocator === null) return { status: "none" };
  await invalidateEnvelope(input.envelopeClient, retiredLocator);
  await clearRetiredLocator(input.store, record.locator, retiredLocator);
  return { status: "invalidated", retiredLocator };
}

/** Generates the key and its locator, zeroing a malformed key on failure. */
function generateKeyAndLocator(randomBytes?: RandomBytes): {
  readonly recoveryKey: Uint8Array;
  readonly locator: string;
} {
  const recoveryKey = generateRecoveryKey(randomBytes);
  try {
    return { recoveryKey, locator: deriveLocator(recoveryKey) };
  } catch (cause) {
    recoveryKey.fill(0);
    throw new RecoveryKeyRotationError(
      "prepare-failed",
      "The new recovery key could not be generated. Your current recovery key still works.",
      { cause }
    );
  }
}

/**
 * Reads the new envelope back from every service that answered and requires it
 * to open with the new key to the same Account Secret. A PUT that returned 2xx
 * is not proof the envelope is usable; this is. The returned candidates are the
 * services that actually serve it, which is also the replication proof.
 */
async function verifyNewEnvelope(
  client: EnvelopeClient,
  locator: string,
  recoveryKey: Uint8Array,
  expectedAccountSecret: Uint8Array,
  version: number
): Promise<readonly EnvelopeCandidate[]> {
  const candidates = await client.getCandidates(locator);
  if (candidates.length === 0) {
    throw new RecoveryKeyRotationError(
      "verification-failed",
      "The new account envelope was stored but could not be read back. Your current recovery key still works."
    );
  }
  for (const candidate of candidates) {
    if (candidate.version !== version) {
      throw new RecoveryKeyRotationError(
        "verification-failed",
        "The new account envelope was stored at an unexpected version. Your current recovery key still works."
      );
    }
    let opened: Uint8Array;
    try {
      opened = openEnvelope(candidate.bytes, recoveryKey);
    } catch (cause) {
      throw new RecoveryKeyRotationError(
        "verification-failed",
        "The new account envelope could not be opened with the new recovery key. Your current recovery key still works.",
        { cause }
      );
    }
    const matches = bytesEqual(opened, expectedAccountSecret);
    opened.fill(0);
    if (!matches) {
      throw new RecoveryKeyRotationError(
        "verification-failed",
        "The new account envelope did not contain this workspace's Account Secret. Your current recovery key still works."
      );
    }
  }
  return candidates;
}

export async function prepareRecoveryKeyRotation(
  input: PrepareRotationInput
): Promise<PreparedRotation> {
  const { record, store, envelopeClient: client } = input;
  const envelopeScope = input.envelopeScope ?? record.envelopeScope ?? undefined;

  // A previous rotation already moved this record but could not confirm that
  // its own old envelope was removed. Starting another rotation would overwrite
  // that marker and orphan the old key for good.
  if (record.retiredLocator !== undefined && record.retiredLocator !== null) {
    throw new RecoveryKeyRotationError(
      "pending-invalidation",
      "The previous recovery-key rotation did not confirm that its old envelope was removed. Finish that invalidation before starting another rotation. Your current recovery key still works."
    );
  }

  let expectedAccountSecret: Uint8Array;
  try {
    expectedAccountSecret = Uint8Array.from(assertAccountSecret(input.accountSecret));
  } catch (cause) {
    throw new RecoveryKeyRotationError(
      "invalid-account-secret",
      "The Account Secret is invalid, so the recovery key cannot be rotated.",
      { cause }
    );
  }

  if (record.accountSecret !== toBase64Url(expectedAccountSecret)) {
    expectedAccountSecret.fill(0);
    throw new RecoveryKeyRotationError(
      "account-secret-mismatch",
      "That Account Secret does not belong to the stored workspace. Nothing was changed."
    );
  }
  // A linked device never had a recovery key or an envelope, so it cannot know
  // which old envelope to invalidate. Rotation would leave the old key valid.
  if (record.locator === null || record.envelopeVersion === null) {
    expectedAccountSecret.fill(0);
    throw new RecoveryKeyRotationError(
      "no-envelope",
      "This workspace was linked to this device and has no account envelope here. Rotate the key on a device that created or restored it."
    );
  }

  const { recoveryKey, locator } = generateKeyAndLocator(input.randomBytes);
  // A repeated key would make the new locator the old one, and the invalidation
  // step would then delete the envelope that was just written. Refuse before
  // any request.
  if (locator === record.locator) {
    recoveryKey.fill(0);
    expectedAccountSecret.fill(0);
    throw new RecoveryKeyRotationError(
      "key-collision",
      "The new recovery key collided with the current one. Nothing was changed; try again."
    );
  }

  let envelope: Uint8Array;
  try {
    envelope = sealEnvelope(
      { accountSecret: expectedAccountSecret, recoveryKey },
      input.randomBytes
    );
  } catch (cause) {
    recoveryKey.fill(0);
    expectedAccountSecret.fill(0);
    throw new RecoveryKeyRotationError(
      "prepare-failed",
      "The new account envelope could not be sealed. Your current recovery key still works.",
      { cause }
    );
  }
  const displayKey = encodeRecoveryKey(recoveryKey);

  let version: number;
  let verified: readonly EnvelopeCandidate[];
  try {
    const put = await client.put(locator, envelope, ENVELOPE_VERSION, envelopeScope);
    version = put.version;
  } catch (cause) {
    recoveryKey.fill(0);
    expectedAccountSecret.fill(0);
    throw new RecoveryKeyRotationError(
      "prepare-failed",
      "The new account envelope could not be stored. Your current recovery key still works.",
      { cause }
    );
  }

  try {
    verified = await verifyNewEnvelope(
      client,
      locator,
      recoveryKey,
      expectedAccountSecret,
      version
    );
  } catch (error) {
    // The new envelope is unreferenced and unconfirmed; remove it so a retry
    // does not leave an orphan behind.
    await discardEnvelope(client, locator);
    recoveryKey.fill(0);
    throw error instanceof RecoveryKeyRotationError
      ? error
      : new RecoveryKeyRotationError(
          "verification-failed",
          "The new account envelope could not be verified. Your current recovery key still works.",
          { cause: error }
        );
  } finally {
    // The raw key is not needed after verification. Only the encoded display
    // copy remains, and confirm/cancel clears it.
    recoveryKey.fill(0);
    expectedAccountSecret.fill(0);
  }

  // The PUT result says only which services answered. Replication is what the
  // read-back found, so a service that answers 2xx without storing is missing.
  const pendingBases = missingBases(client, verified, version);
  const replicatedEverywhere = pendingBases.length === 0;

  let state: RotationState = "prepared";
  let busy = false;
  let shownKey: string | null = displayKey;
  let replicated = replicatedEverywhere;
  let pending = pendingBases;
  const retiredLocator = record.locator!;

  const outcome = (): RotationOutcome => ({
    locator,
    envelopeVersion: version,
    retiredLocator,
    replicatedEverywhere: replicated,
    pendingBases: [...pending]
  });

  return {
    get recoveryKey() {
      return shownKey ?? "";
    },
    get locator() {
      return locator;
    },
    get envelopeVersion() {
      return version;
    },
    get replicatedEverywhere() {
      return replicated;
    },
    get pendingBases() {
      return [...pending];
    },
    get state() {
      return state;
    },

    async confirm(options) {
      if (state !== "prepared") throw stateError();
      if (busy) throw busyError();
      if (!options.confirmedSaved) {
        throw new RecoveryKeyRotationError(
          "confirmation-required",
          "Confirm that the new recovery key is saved before replacing the old one."
        );
      }
      // The old key must not be deleted while the only new copy is on one
      // service. A 2xx PUT is not proof, so this follows the read-back.
      if (!replicated) {
        throw new RecoveryKeyRotationError(
          "replication-incomplete",
          "The new account envelope is not stored on every configured service yet. Retry replication before replacing the old recovery key."
        );
      }

      // The transition is acquired synchronously, before the first await. A
      // cancel that starts while `store.load()` is pending sees `confirming`
      // (or `busy`) and is refused instead of deleting the new envelope.
      busy = true;
      state = "confirming";
      try {
        // Another tab may have rotated or cleared this account since prepare.
        // Never overwrite a record this rotation did not read.
        let current: AccountSecretRecord | null;
        try {
          current = await store.load();
        } catch (cause) {
          state = "prepared";
          throw new RecoveryKeyRotationError(
            "local-write-failed",
            "The stored account record could not be read. Your current recovery key still works.",
            { cause }
          );
        }
        if (
          current === null ||
          current.accountSecret !== record.accountSecret ||
          current.locator !== record.locator
        ) {
          await discardEnvelope(client, locator);
          state = "failed";
          shownKey = null;
          throw new RecoveryKeyRotationError(
            "record-changed",
            "This workspace changed on this device while the key was being rotated. Your current recovery key still works."
          );
        }
        if (current.retiredLocator !== undefined && current.retiredLocator !== null) {
          // A previous rotation still owes a DELETE. Moving now would overwrite
          // its marker and orphan that old key, so keep this rotation prepared
          // until the invalidation is resumed.
          state = "prepared";
          throw new RecoveryKeyRotationError(
            "pending-invalidation",
            "A previous recovery-key rotation did not confirm that its old envelope was removed. Finish that invalidation before replacing this recovery key. Your current recovery key still works."
          );
        }

        const moved: AccountSecretRecord = {
          ...record,
          locator,
          envelopeVersion: version,
          // The pin is scoped to the locator. Carrying the old locator's pin
          // across would make `assertEnvelopePin` reject the new envelope.
          pinnedEnvelopeVersion: version,
          // Persisted before the DELETE so a restart can finish the
          // invalidation instead of losing the only record of the old key.
          retiredLocator
        };
        try {
          await store.save(moved);
        } catch (cause) {
          // The local record did not move, so the old key must stay valid. Drop
          // the unconfirmed new envelope instead of leaving an orphan.
          await discardEnvelope(client, locator);
          state = "failed";
          shownKey = null;
          throw new RecoveryKeyRotationError(
            "local-write-failed",
            "The new recovery key could not be stored on this device. Your current recovery key still works.",
            { cause }
          );
        }

        // Only now, with the new envelope verified, replicated and the local
        // record durable, is the old envelope invalidated. The local move
        // happens first on purpose: if it failed after the DELETE, the old key
        // would already be gone while this device still pointed at it.
        try {
          await invalidateEnvelope(client, retiredLocator);
        } catch (error) {
          state = "incomplete";
          throw error;
        }
        await clearRetiredLocator(store, locator, retiredLocator);
        state = "committed";
        shownKey = null;
        return outcome();
      } finally {
        busy = false;
      }
    },

    async retryInvalidation() {
      if (state !== "incomplete") throw stateError();
      if (busy) throw busyError();
      busy = true;
      state = "confirming";
      try {
        await invalidateEnvelope(client, retiredLocator);
        await clearRetiredLocator(store, locator, retiredLocator);
        state = "committed";
        shownKey = null;
        return outcome();
      } catch (error) {
        state = "incomplete";
        throw error;
      } finally {
        busy = false;
      }
    },

    async retryReplication() {
      if (state !== "prepared" && state !== "incomplete" && state !== "committed") {
        throw stateError();
      }
      if (busy) throw busyError();
      busy = true;
      try {
        await client.put(locator, envelope, version, envelopeScope);
        // Same rule as prepare: the services that answered the PUT are not the
        // services that proved they store the envelope.
        const candidates = await client.getCandidates(locator);
        const missing = missingBases(client, candidates, version);
        replicated = missing.length === 0;
        pending = missing;
        return { replicatedEverywhere: replicated, pendingBases: [...pending] };
      } catch (cause) {
        throw new RecoveryKeyRotationError(
          "replication-failed",
          "The new account envelope is still missing from some services. The new recovery key works where it was stored.",
          { cause }
        );
      } finally {
        busy = false;
      }
    },

    async cancel() {
      if (busy) throw busyError();
      if (state === "cancelled") {
        return { removedNewEnvelope: true, remainingBases: [] };
      }
      if (state === "incomplete" || state === "committed") {
        throw new RecoveryKeyRotationError(
          "state",
          "The new recovery key is already active on this device. Finish invalidating the old one instead of cancelling."
        );
      }
      if (state !== "prepared") throw stateError();
      busy = true;
      state = "cancelling";
      try {
        const result = await discardEnvelope(client, locator);
        state = "cancelled";
        shownKey = null;
        return result;
      } catch (error) {
        // `discardEnvelope` reports failures instead of throwing; restore the
        // open state if a future change does throw, so cancel stays retryable.
        state = "prepared";
        throw error;
      } finally {
        busy = false;
      }
    },

    toJSON() {
      // Deliberately excludes the recovery key and the locator: a logged
      // rotation object must not carry a bearer capability.
      return {
        state,
        envelopeVersion: version,
        replicatedEverywhere: replicated,
        pendingBases: [...pending]
      };
    },

    toString() {
      return "[recovery-key-rotation]";
    }
  };
}
