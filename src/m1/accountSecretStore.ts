/**
 * Local Account Secret storage.
 *
 * The Account Secret is the root of the local owner, but it is not the
 * recovery key. It is stored in IndexedDB under an account-scoped key and
 * nowhere else: no localStorage, no cookie, no server, no log. The recovery
 * key is never stored at all.
 *
 * The record is sealed before it is written: the 32 secret bytes are encrypted
 * with a non-extractable AES-GCM wrapping key generated when the record is first
 * sealed, and the ciphertext and that key handle are written together in the
 * same record. A copy of the stored value therefore no longer contains a
 * plaintext secret field, and WebCrypto will not export the handle. A copy of
 * the whole browser profile is a different question this layer cannot answer;
 * `accountSecretWrap.ts` states exactly what the seal does and does not protect.
 *
 * A record written before the seal existed holds the secret as plaintext. It is
 * upgraded on read: the sealed copy is written to a staging key first, read
 * back and opened, and only then does it replace the plaintext record. A
 * failure at any step leaves the plaintext record in place, so the workspace
 * still opens in this session. The upgrade is a logical overwrite, not a secure
 * erase of the old value.
 *
 * Reading or writing problems are surfaced to the caller, which fails closed
 * instead of creating an ephemeral owner. A legacy mnemonic-only record cannot
 * be migrated, because the owner would change; the caller shows a pre-release
 * reset instead.
 */

import { ACCOUNT_SECRET_BYTES, ENVELOPE_VERSION, toBase64Url } from "./accountSecret";
import {
  accountSecretBytesEqual,
  canWrapAccountSecret,
  openSealedAccountSecret,
  parseSealedAccountSecret,
  wrapAccountSecret,
  type SealedAccountSecret
} from "./accountSecretWrap";

export const ACCOUNT_SECRET_DATABASE = "cottage-m1-owner";
export const ACCOUNT_SECRET_STORE = "owner";
export const ACCOUNT_SECRET_KEY_PREFIX = "accountSecret:";
export const LEGACY_MNEMONIC_KEY_PREFIX = "mnemonic:";
/**
 * Holds a sealed copy only while a plaintext record is being upgraded, so the
 * plaintext is never removed before its replacement has been proven readable.
 * The prefix comes before the user id so an id that ends in `.upgrading` cannot
 * collide with another account's staging key.
 */
export const ACCOUNT_SECRET_STAGING_PREFIX = "accountSecret.upgrading:";

/** Account-scoped key. Account B never reads account A's secret. */
export function accountSecretKey(userId: string): string {
  return `${ACCOUNT_SECRET_KEY_PREFIX}${userId}`;
}

export function accountSecretStagingKey(userId: string): string {
  return `${ACCOUNT_SECRET_STAGING_PREFIX}${userId}`;
}

export function legacyMnemonicKey(userId: string): string {
  return `${LEGACY_MNEMONIC_KEY_PREFIX}${userId}`;
}

export interface AccountSecretRecord {
  /** The authenticated account this secret belongs to. */
  readonly userId: string;
  /** 32 raw bytes, base64url encoded for structured storage. */
  readonly accountSecret: string;
  /**
   * 43-character envelope locator, safe to cache for deletion. A device linked
   * from another device has no recovery key and therefore no envelope locator;
   * it stores null here and never deletes a remote envelope.
   */
  readonly locator: string | null;
  /** Envelope version written at enrollment or last restored; null when linked. */
  readonly envelopeVersion: number | null;
  /**
   * Highest envelope version this device has successfully opened. A later
   * restore that sees only lower versions fails closed instead of rolling back.
   * Linked records use 0 until a recovery-key restore pins a real version.
   */
  readonly pinnedEnvelopeVersion: number;
  /**
   * The locator a rotation retired whose envelope is not yet confirmed gone.
   * Present only while an invalidation is pending, so a restart can finish it.
   * It never equals `locator`: a record must never target its current envelope.
   */
  readonly retiredLocator?: string | null;
  readonly createdAt: string;
  /** Set only after the user confirms they stored the recovery key. */
  readonly acknowledgedAt: string | null;
}

export type AccountSecretStoreErrorCode =
  | "unavailable"
  | "unreadable"
  | "unwritable"
  | "corrupt"
  | "exists";

export class AccountSecretStoreError extends Error {
  readonly code: AccountSecretStoreErrorCode;

  constructor(code: AccountSecretStoreErrorCode) {
    super(
      code === "unavailable"
        ? "Local account storage is unavailable."
        : code === "unreadable"
          ? "The local account secret could not be read."
          : code === "corrupt"
            ? "The local account secret is invalid."
            : code === "exists"
              ? "This account already has a stored Account Secret."
              : "The local account secret could not be saved."
    );
    this.name = "AccountSecretStoreError";
    this.code = code;
  }
}

export interface AccountSecretStore {
  load(): Promise<AccountSecretRecord | null>;
  /** Writes only when this account has no record. Refuses to replace one. */
  create(record: AccountSecretRecord): Promise<void>;
  /**
   * Updates an existing record for the same Account Secret. Refuses to replace
   * a different owner's record; creation must use `create`.
   */
  save(record: AccountSecretRecord): Promise<void>;
  acknowledge(at: string): Promise<AccountSecretRecord>;
  /** True only when this account has an old mnemonic record. */
  hasLegacyMnemonic(): Promise<boolean>;
  /** Removes only this account's legacy mnemonic record. */
  clearLegacyMnemonic(): Promise<void>;
  clear(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const BASE64URL_RE = /^[A-Za-z0-9_-]{43}$/;

function decodeSecret(value: unknown): string | null {
  if (typeof value !== "string" || !BASE64URL_RE.test(value)) return null;
  let binary: string;
  try {
    binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  if (binary.length !== ACCOUNT_SECRET_BYTES) return null;
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return toBase64Url(bytes) === value ? value : null;
}

function secretBytes(accountSecret: string): Uint8Array {
  const binary = atob(accountSecret.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** The metadata every stored record carries, in the form the API returns. */
type StoredMetadata = Omit<AccountSecretRecord, "userId" | "accountSecret">;

function parseMetadata(value: Record<string, unknown>): StoredMetadata {
  // Envelope-backed records carry both fields. A linked record carries neither;
  // exactly one null is a corrupt record, not a linked one.
  let locator: string | null;
  let envelopeVersion: number | null;
  if (value.locator === null && value.envelopeVersion === null) {
    locator = null;
    envelopeVersion = null;
  } else if (
    typeof value.locator === "string" &&
    BASE64URL_RE.test(value.locator) &&
    typeof value.envelopeVersion === "number" &&
    Number.isInteger(value.envelopeVersion) &&
    value.envelopeVersion >= ENVELOPE_VERSION
  ) {
    locator = value.locator;
    envelopeVersion = value.envelopeVersion;
  } else {
    throw new AccountSecretStoreError("corrupt");
  }

  // Linked records have no envelope; 0 is the floor until a recovery-key
  // restore on this device pins a real version.
  const versionFloor = envelopeVersion ?? 0;
  const pinnedEnvelopeVersion =
    value.pinnedEnvelopeVersion === undefined ? versionFloor : value.pinnedEnvelopeVersion;
  if (
    typeof pinnedEnvelopeVersion !== "number" ||
    !Number.isInteger(pinnedEnvelopeVersion) ||
    pinnedEnvelopeVersion < versionFloor
  ) {
    throw new AccountSecretStoreError("corrupt");
  }
  // A pending retirement is only meaningful for an envelope-backed record and
  // must never name the envelope the record currently points at.
  let retiredLocator: string | null = null;
  if (value.retiredLocator !== undefined && value.retiredLocator !== null) {
    if (
      locator === null ||
      typeof value.retiredLocator !== "string" ||
      !BASE64URL_RE.test(value.retiredLocator) ||
      value.retiredLocator === locator
    ) {
      throw new AccountSecretStoreError("corrupt");
    }
    retiredLocator = value.retiredLocator;
  }
  if (typeof value.createdAt !== "string") throw new AccountSecretStoreError("corrupt");
  if (value.acknowledgedAt !== null && typeof value.acknowledgedAt !== "string") {
    throw new AccountSecretStoreError("corrupt");
  }

  return {
    locator,
    envelopeVersion,
    pinnedEnvelopeVersion,
    ...(retiredLocator === null ? {} : { retiredLocator }),
    createdAt: value.createdAt,
    acknowledgedAt: value.acknowledgedAt as string | null
  };
}

/** Which form the secret took in the stored record. */
type StoredSecretForm =
  | { readonly form: "plaintext" }
  | { readonly form: "sealed"; readonly sealed: SealedAccountSecret };

interface StoredRecord {
  readonly record: AccountSecretRecord;
  readonly stored: StoredSecretForm;
}

/** A record left at the staging key by an interrupted upgrade. */
interface StagedRecord {
  readonly record: AccountSecretRecord;
  readonly sealed: SealedAccountSecret;
}

/**
 * Parses one stored value. A record with both a sealed secret and a plaintext
 * one is rejected rather than resolved: this client never writes that shape,
 * and picking a side could hand back an attacker-supplied secret.
 */
async function parseStored(value: unknown, userId: string, scope: unknown): Promise<StoredRecord> {
  if (!isRecord(value)) throw new AccountSecretStoreError("corrupt");
  // A record without this account id is legacy or foreign. Do not open it.
  if (value.userId !== userId) throw new AccountSecretStoreError("corrupt");

  const metadata = parseMetadata(value);
  const sealedFields = value.wrappedSecret !== undefined || value.wrappingKey !== undefined;

  if (sealedFields) {
    if (value.accountSecret !== undefined) throw new AccountSecretStoreError("corrupt");
    let sealed: SealedAccountSecret;
    let accountSecret: Uint8Array;
    try {
      sealed = parseSealedAccountSecret(value);
      accountSecret = await openSealedAccountSecret({ userId, sealed, scope });
    } catch {
      // A cleared key store, a foreign key, a moved record and a corrupted
      // ciphertext all land here. None of them may yield an owner.
      throw new AccountSecretStoreError("corrupt");
    }
    return {
      record: { userId, accountSecret: toBase64Url(accountSecret), ...metadata },
      stored: { form: "sealed", sealed }
    };
  }

  const accountSecret = decodeSecret(value.accountSecret);
  if (accountSecret === null) throw new AccountSecretStoreError("corrupt");
  return { record: { userId, accountSecret, ...metadata }, stored: { form: "plaintext" } };
}

/** The stored form of one record: sealed when possible, plaintext otherwise. */
function storedValue(record: AccountSecretRecord, sealed: SealedAccountSecret | null): unknown {
  const base = {
    userId: record.userId,
    locator: record.locator,
    envelopeVersion: record.envelopeVersion,
    pinnedEnvelopeVersion: record.pinnedEnvelopeVersion,
    // Omitted rather than written as undefined/null when there is no pending
    // retirement, so the stored shape stays identical to a record that never
    // rotated.
    ...(record.retiredLocator === undefined || record.retiredLocator === null
      ? {}
      : { retiredLocator: record.retiredLocator }),
    createdAt: record.createdAt,
    acknowledgedAt: record.acknowledgedAt
  };
  if (sealed === null) return { ...base, accountSecret: record.accountSecret };
  return { ...base, wrappedSecret: sealed.wrappedSecret, wrappingKey: sealed.wrappingKey };
}

/** A minimal async key/value contract for deterministic adapter tests. */
export interface AccountSecretKeyValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Atomic create-if-absent. Implementations with a real transaction must
   * perform the check and the write in that transaction. Returns false when a
   * value already exists.
   */
  createIfAbsent?(key: string, value: unknown): Promise<boolean>;
}

export function createMemoryAccountSecretKeyValueStore(
  initial?: Record<string, unknown>
): AccountSecretKeyValueStore {
  const values = new Map<string, unknown>(Object.entries(initial ?? {}));
  return {
    async get(key) {
      return values.get(key);
    },
    async set(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
    async createIfAbsent(key, value) {
      const existing = values.get(key);
      if (existing !== undefined && existing !== null) return false;
      values.set(key, value);
      return true;
    }
  };
}

let reportedUnsealed = false;

/**
 * Says once per page that the record is not sealed, so a browser that cannot
 * keep a wrapping key is visible in the console instead of degrading silently.
 * The message names a capability, never a secret.
 */
function reportUnsealed(): void {
  if (reportedUnsealed) return;
  reportedUnsealed = true;
  console.warn("[m1] Account Secret stored without a wrapping key: the local record is plaintext.");
}

export interface AccountSecretStoreOptions {
  /**
   * Test injection point for WebCrypto. Defaults to the global scope, which is
   * what production uses.
   */
  readonly scope?: unknown;
}

/**
 * The store contract shared by the IndexedDB adapter and test adapters. It
 * never logs or returns the secret anywhere except the caller that asked for
 * it.
 */
export function createAccountSecretStore(
  values: AccountSecretKeyValueStore,
  userId: string,
  options: AccountSecretStoreOptions = {}
): AccountSecretStore {
  const key = accountSecretKey(userId);
  const stagingKey = accountSecretStagingKey(userId);
  const scope = options.scope ?? globalThis;

  async function readPrimary(): Promise<StoredRecord | null> {
    let raw: unknown;
    try {
      raw = await values.get(key);
    } catch {
      throw new AccountSecretStoreError("unreadable");
    }
    if (raw === undefined || raw === null) return null;
    return parseStored(raw, userId, scope);
  }

  /**
   * A staging copy left by an interrupted upgrade. A read failure is reported
   * rather than treated as "no staging": the caller only asks after the primary
   * failed, and a transient error there is not the same thing as a missing
   * recovery copy.
   */
  async function readStaging(): Promise<StagedRecord | null> {
    let raw: unknown;
    try {
      raw = await values.get(stagingKey);
    } catch {
      throw new AccountSecretStoreError("unreadable");
    }
    if (raw === undefined || raw === null) return null;
    try {
      const staged = await parseStored(raw, userId, scope);
      if (staged.stored.form !== "sealed") return null;
      return { record: staged.record, sealed: staged.stored.sealed };
    } catch {
      return null;
    }
  }

  async function deleteStaging(): Promise<void> {
    try {
      await values.delete(stagingKey);
    } catch {
      // A leftover staging copy is sealed, so it leaks nothing, and the next
      // load of a sealed primary or the next clear removes it.
    }
  }

  /** Reads a location back and proves it holds `expected`. */
  async function verifyStored(at: string, expected: Uint8Array): Promise<void> {
    let raw: unknown;
    try {
      raw = await values.get(at);
    } catch {
      throw new AccountSecretStoreError("corrupt");
    }
    if (raw === undefined || raw === null) throw new AccountSecretStoreError("corrupt");
    const stored = await parseStored(raw, userId, scope);
    if (!accountSecretBytesEqual(secretBytes(stored.record.accountSecret), expected)) {
      throw new AccountSecretStoreError("corrupt");
    }
  }

  /**
   * Seals a record for writing. Returns null when this context cannot produce a
   * wrapping key; the caller then writes the plaintext form and reports once.
   */
  async function sealFor(record: AccountSecretRecord): Promise<SealedAccountSecret | null> {
    if (!canWrapAccountSecret(scope)) {
      reportUnsealed();
      return null;
    }
    try {
      return await wrapAccountSecret({
        userId,
        accountSecret: secretBytes(record.accountSecret),
        scope
      });
    } catch {
      reportUnsealed();
      return null;
    }
  }

  /**
   * One-way upgrade of a plaintext record. The sealed copy goes to the staging
   * key, is read back and opened, and only then replaces the plaintext record.
   * Every failure path returns the plaintext record unchanged, so a browser that
   * cannot create or read back a wrapping key in this session keeps the record
   * it already had instead of losing the workspace.
   */
  async function upgrade(current: StoredRecord): Promise<StoredRecord> {
    const expected = secretBytes(current.record.accountSecret);
    const sealed = await sealFor(current.record);
    if (sealed === null) return current;

    const sealedValue = storedValue(current.record, sealed);
    try {
      await values.set(stagingKey, sealedValue);
      await verifyStored(stagingKey, expected);
    } catch {
      // Nothing readable was produced, so the plaintext record stays as it is.
      reportUnsealed();
      await deleteStaging();
      return current;
    }

    // The sealed copy is readable from storage, so the plaintext can go. One
    // put: either the sealed record or the old value survives, never a mix.
    try {
      await values.set(key, sealedValue);
    } catch {
      await deleteStaging();
      return current;
    }

    try {
      await verifyStored(key, expected);
    } catch {
      // Keep the staging copy: it is the only readable record left.
      return current;
    }
    await deleteStaging();
    return { record: current.record, stored: { form: "sealed", sealed } };
  }

  /**
   * Uses this account's record, upgrading a plaintext one in place. A sealed
   * record that no longer opens falls back to the staging copy an interrupted
   * upgrade left behind, and only then fails as corrupt.
   */
  async function loadStored(): Promise<StoredRecord | null> {
    let primary: StoredRecord | null;
    try {
      primary = await readPrimary();
    } catch (error) {
      if (!(error instanceof AccountSecretStoreError) || error.code !== "corrupt") throw error;
      const staged = await readStaging();
      if (staged === null) throw error;
      // Restore the record the browser can still open. A failed write here is
      // not fatal for this session, which already holds the opened record.
      try {
        await values.set(key, storedValue(staged.record, staged.sealed));
        await deleteStaging();
      } catch {
        // Leave the staging copy for the next attempt.
      }
      return { record: staged.record, stored: { form: "sealed", sealed: staged.sealed } };
    }
    if (primary === null) return null;
    if (primary.stored.form === "sealed") {
      // `upgrade()` always writes staging before the primary and removes it only
      // after both reads verify, so a staging copy beside an openable sealed
      // record is left over from an interrupted upgrade and is stale.
      await deleteStaging();
      return primary;
    }
    return upgrade(primary);
  }

  /** Seals a record for writing, reusing an existing sealed secret verbatim. */
  async function storedValueFor(
    record: AccountSecretRecord,
    current: StoredRecord | null
  ): Promise<unknown> {
    // Never downgrade: a record that is already sealed keeps its key and
    // ciphertext, so a later write cannot turn it back into plaintext. Reuse is
    // only safe for the secret that ciphertext was written for, and
    // `current.record.accountSecret` is the value opened from it. Checking here
    // keeps the invariant local instead of relying on every caller.
    if (current !== null && current.stored.form === "sealed") {
      if (record.accountSecret !== current.record.accountSecret) {
        throw new AccountSecretStoreError("exists");
      }
      return storedValue(record, current.stored.sealed);
    }
    const sealed = await sealFor(record);
    return storedValue(record, sealed);
  }

  /** Atomic create-if-absent, or get-then-set where an adapter lacks one. */
  async function insert(value: unknown): Promise<boolean> {
    if (typeof values.createIfAbsent === "function") {
      return values.createIfAbsent(key, value);
    }
    const existing = await values.get(key);
    if (existing !== undefined && existing !== null) return false;
    await values.set(key, value);
    return true;
  }

  /** Removes a record that was just written but could not be read back. */
  async function discardUnverified(): Promise<void> {
    try {
      await values.delete(key);
    } catch {
      // Nothing more can be done; the caller still reports the failure.
    }
  }

  return {
    async load() {
      const stored = await loadStored();
      return stored === null ? null : stored.record;
    },
    async create(record) {
      if (record.userId !== userId) throw new AccountSecretStoreError("unwritable");
      const expected = secretBytes(record.accountSecret);
      const sealed = await sealFor(record);

      let created: boolean;
      try {
        created = await insert(storedValue(record, sealed));
      } catch {
        // The store rejected the sealed value itself: a `DataCloneError` for the
        // key handle, a quota error, or an adapter that will not clone a
        // `CryptoKey`. The plaintext record is what the old build wrote, and a
        // working workspace is better than a failed creation.
        if (sealed === null) throw new AccountSecretStoreError("unwritable");
        reportUnsealed();
        try {
          created = await insert(storedValue(record, null));
        } catch {
          throw new AccountSecretStoreError("unwritable");
        }
        if (!created) throw new AccountSecretStoreError("exists");
        try {
          await verifyStored(key, expected);
          return;
        } catch {
          await discardUnverified();
          throw new AccountSecretStoreError("unwritable");
        }
      }
      if (!created) throw new AccountSecretStoreError("exists");

      // Prove the record that was just written opens. Inserting it only says
      // the store accepted the value; it does not say the key handle is usable
      // after the write. Without this, a profile that drops or cannot clone the
      // handle would surface as a corrupt record on the next load.
      try {
        await verifyStored(key, expected);
        return;
      } catch {
        if (sealed === null) {
          await discardUnverified();
          throw new AccountSecretStoreError("unwritable");
        }
      }

      // The handle did not survive. Fall back to the form the old build wrote
      // and report the downgrade, instead of leaving an unreadable record.
      reportUnsealed();
      try {
        await values.set(key, storedValue(record, null));
        await verifyStored(key, expected);
      } catch {
        await discardUnverified();
        throw new AccountSecretStoreError("unwritable");
      }
    },
    async save(record) {
      if (record.userId !== userId) throw new AccountSecretStoreError("unwritable");
      // Defence in depth: even a caller that reaches save cannot replace a
      // record that belongs to a different Account Secret. Creation goes
      // through create, which is atomic in the IndexedDB adapter.
      const current = await loadStored();
      if (current !== null && current.record.accountSecret !== record.accountSecret) {
        throw new AccountSecretStoreError("exists");
      }
      try {
        await values.set(key, await storedValueFor(record, current));
      } catch {
        throw new AccountSecretStoreError("unwritable");
      }
    },
    async acknowledge(at) {
      const current = await loadStored();
      if (current === null) throw new AccountSecretStoreError("unreadable");
      const next: AccountSecretRecord = { ...current.record, acknowledgedAt: at };
      try {
        await values.set(key, await storedValueFor(next, current));
      } catch {
        throw new AccountSecretStoreError("unwritable");
      }
      return next;
    },
    async hasLegacyMnemonic() {
      try {
        const raw = await values.get(legacyMnemonicKey(userId));
        return raw !== undefined && raw !== null;
      } catch {
        throw new AccountSecretStoreError("unreadable");
      }
    },
    async clearLegacyMnemonic() {
      try {
        await values.delete(legacyMnemonicKey(userId));
      } catch {
        throw new AccountSecretStoreError("unwritable");
      }
    },
    async clear() {
      // The staging copy goes first. If the primary delete then fails, load()
      // still returns the old record; with the order reversed, a complete
      // openable staging record could outlive the primary and resurrect the old
      // owner through the corrupt-primary recovery path.
      try {
        await values.delete(stagingKey);
      } catch {
        throw new AccountSecretStoreError("unwritable");
      }
      try {
        await values.delete(key);
      } catch {
        throw new AccountSecretStoreError("unwritable");
      }
    }
  };
}

/** Newly created records start unacknowledged. */
export function newAccountSecretRecord(
  accountSecret: Uint8Array,
  locator: string,
  envelopeVersion: number,
  userId: string,
  now: () => Date = () => new Date()
): AccountSecretRecord {
  return {
    userId,
    accountSecret: toBase64Url(accountSecret),
    locator,
    envelopeVersion,
    pinnedEnvelopeVersion: envelopeVersion,
    createdAt: now().toISOString(),
    acknowledgedAt: null
  };
}

/**
 * A record for a device that received the Account Secret by linking. There is
 * no recovery key on this device, so there is no envelope locator to write or
 * delete. The record is acknowledged immediately: the link flow has no recovery
 * key to confirm, and the secret is already stored.
 */
export function newLinkedAccountSecretRecord(
  accountSecret: Uint8Array,
  userId: string,
  now: () => Date = () => new Date()
): AccountSecretRecord {
  const createdAt = now().toISOString();
  return {
    userId,
    accountSecret: toBase64Url(accountSecret),
    locator: null,
    envelopeVersion: null,
    pinnedEnvelopeVersion: 0,
    createdAt,
    acknowledgedAt: createdAt
  };
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(ACCOUNT_SECRET_DATABASE, 1);
    } catch {
      reject(new AccountSecretStoreError("unavailable"));
      return;
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(ACCOUNT_SECRET_STORE)) {
        database.createObjectStore(ACCOUNT_SECRET_STORE);
      }
    };
    request.onerror = () => reject(new AccountSecretStoreError("unavailable"));
    request.onblocked = () => reject(new AccountSecretStoreError("unavailable"));
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

/**
 * IndexedDB adapter. The caller must handle a rejected open (private browsing,
 * disabled storage, or a blocked upgrade) as a hard owner-gate failure.
 */
export function createIndexedDbAccountSecretKeyValueStore(
  factory: IDBFactory | undefined = globalThis.indexedDB
): AccountSecretKeyValueStore {
  if (!factory) throw new AccountSecretStoreError("unavailable");

  async function withStore<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => Promise<T>
  ): Promise<T> {
    let database: IDBDatabase;
    try {
      database = await openDatabase(factory);
    } catch {
      throw new AccountSecretStoreError("unavailable");
    }

    try {
      const transaction = database.transaction(ACCOUNT_SECRET_STORE, mode);
      const completed = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () =>
          reject(transaction.error ?? new AccountSecretStoreError("unreadable"));
        transaction.onerror = () =>
          reject(transaction.error ?? new AccountSecretStoreError("unreadable"));
      });
      const store = transaction.objectStore(ACCOUNT_SECRET_STORE);
      const result = await Promise.all([run(store), completed]).then(([value]) => value);
      return result;
    } finally {
      database.close();
    }
  }

  return {
    async get(key) {
      return withStore("readonly", (store) => requestResult(store.get(key)));
    },
    async set(key, value) {
      await withStore("readwrite", async (store) => {
        await requestResult(store.put(value, key));
      });
    },
    async delete(key) {
      await withStore("readwrite", async (store) => {
        await requestResult(store.delete(key));
      });
    },
    async createIfAbsent(key, value) {
      return withStore("readwrite", async (store) => {
        const existing = await requestResult(store.get(key));
        if (existing !== undefined && existing !== null) return false;
        await requestResult(store.put(value, key));
        return true;
      });
    }
  };
}
