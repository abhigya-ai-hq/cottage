/**
 * Wrapping key for the stored Account Secret.
 *
 * The Account Secret is the root of the local owner, so the stored record should
 * not carry it as readable text. The record holds the 32 secret bytes sealed
 * with AES-GCM under a separate `CryptoKey` generated with `extractable: false`,
 * and only that handle can open them. A fresh wrapping key is generated when a
 * record is first sealed (creation, or the upgrade of a plaintext record); later
 * writes reuse the handle.
 *
 * What the seal buys:
 *
 * - The stored record no longer contains a plaintext secret field. Copying the
 *   record itself — a support dump, `JSON.stringify`, a naive IndexedDB
 *   enumerator — yields a nonce, a ciphertext and an opaque handle.
 * - `crypto.subtle.exportKey` and `wrapKey` fail on the handle, so script
 *   cannot read the key material through WebCrypto.
 *
 * What it does not buy, and must not be described as buying:
 *
 * - Script already running in this origin can still ask the browser to decrypt.
 *   No browser-only scheme without a user passphrase stops that.
 * - Whether a copy of the browser profile can use the handle is up to the user
 *   agent. W3C leaves key storage to the implementation. Firefox does not bind a
 *   non-extractable IndexedDB key to the profile, so a copied profile opened at
 *   the same origin can use it (Mozilla bug 1556794, still open; reproduced in
 *   Chromium 74). The seal closes the plainly-readable value, not the
 *   disk/profile gap.
 * - It says nothing about superseded values. The upgrade overwrites the record
 *   logically; IndexedDB keeps old values in its backing store until compaction,
 *   and the account-secret database does not enable `secure_delete`. The upgrade
 *   is not a secure erase.
 *
 * At-rest protection against a copied profile needs a user passphrase, WebAuthn
 * PRF, or a native keychain-held key. None of those is implemented here.
 *
 * The associated data binds a sealed secret to one account id, so a record
 * copied under another account's key cannot be opened. The version byte is part
 * of the same record, so a future format is a new version rather than a guess.
 *
 * Like `accountSecret.ts`, this module is pure: no storage, no network, no
 * logging. Randomness and WebCrypto are injectable so tests are deterministic.
 */

import { ACCOUNT_SECRET_BYTES, toBase64Url } from "./accountSecret";

export const WRAPPED_SECRET_VERSION = 1;
export const WRAP_IV_BYTES = 12;
export const WRAP_TAG_BYTES = 16;
export const WRAPPED_SECRET_BYTES = ACCOUNT_SECRET_BYTES + WRAP_TAG_BYTES;

const WRAP_ALGORITHM = "AES-GCM";
const WRAP_KEY_BITS = 256;
const AAD_PREFIX = new TextEncoder().encode("confide/account-secret-wrap/v1");
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** The serializable half of a sealed secret. */
export interface WrappedAccountSecret {
  readonly v: typeof WRAPPED_SECRET_VERSION;
  /** 12-byte nonce, base64url. */
  readonly iv: string;
  /** 32 secret bytes plus the 16-byte tag, base64url. */
  readonly ct: string;
}

/**
 * Both stored fields. They travel together in one record so a single
 * IndexedDB write persists the key and the ciphertext it opens, or neither.
 */
export interface SealedAccountSecret {
  readonly wrappedSecret: WrappedAccountSecret;
  /** Non-extractable AES-GCM key. WebCrypto will not export its bytes. */
  readonly wrappingKey: CryptoKey;
}

export type AccountSecretWrapErrorCode = "unavailable" | "invalid";

export class AccountSecretWrapError extends Error {
  readonly code: AccountSecretWrapErrorCode;

  constructor(code: AccountSecretWrapErrorCode, message: string) {
    super(message);
    this.name = "AccountSecretWrapError";
    this.code = code;
  }
}

interface CryptoScope {
  readonly subtle?: SubtleCrypto;
  readonly getRandomValues?: (array: Uint8Array) => Uint8Array;
}

function cryptoScope(scope: unknown): CryptoScope | null {
  if (typeof scope !== "object" || scope === null) return null;
  const candidate = (scope as { readonly crypto?: unknown }).crypto;
  if (typeof candidate !== "object" || candidate === null) return null;
  return candidate as CryptoScope;
}

function subtleOf(scope: unknown): SubtleCrypto {
  const subtle = cryptoScope(scope)?.subtle;
  if (
    typeof subtle !== "object" ||
    subtle === null ||
    typeof subtle.generateKey !== "function" ||
    typeof subtle.encrypt !== "function" ||
    typeof subtle.decrypt !== "function"
  ) {
    throw new AccountSecretWrapError(
      "unavailable",
      "WebCrypto is unavailable, so the Account Secret cannot be sealed."
    );
  }
  return subtle;
}

/**
 * True when this context can generate and use a wrapping key. A page served
 * over plain HTTP, or a webview that treats its custom scheme as insecure, has
 * no `crypto.subtle`; the caller then keeps the record in the plaintext form the
 * browser already had instead of failing the workspace. This says nothing about
 * whether a generated handle survives a restart or a profile move.
 */
export function canWrapAccountSecret(scope: unknown = globalThis): boolean {
  const subtle = cryptoScope(scope)?.subtle;
  return (
    typeof subtle === "object" &&
    subtle !== null &&
    typeof subtle.generateKey === "function" &&
    typeof subtle.encrypt === "function" &&
    typeof subtle.decrypt === "function"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

function decodeBase64Url(value: string, expectedBytes: number): Uint8Array<ArrayBuffer> {
  if (!BASE64URL_RE.test(value)) {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret is malformed.");
  }
  let binary: string;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret is malformed.");
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  // Round-tripping rejects a non-canonical encoding of the same bytes.
  if (bytes.length !== expectedBytes || toBase64Url(bytes) !== value) {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret is malformed.");
  }
  return bytes;
}

/**
 * `"confide/account-secret-wrap/v1" || 0x00 || u32be(len(userId)) || userId`.
 * The length prefix keeps two different account ids from composing the same
 * associated data.
 */
function associatedData(userId: string): Uint8Array<ArrayBuffer> {
  const id = new TextEncoder().encode(userId);
  const output = new Uint8Array(AAD_PREFIX.length + 1 + 4 + id.length);
  output.set(AAD_PREFIX, 0);
  output[AAD_PREFIX.length] = 0x00;
  new DataView(output.buffer).setUint32(AAD_PREFIX.length + 1, id.length, false);
  output.set(id, AAD_PREFIX.length + 5);
  return output;
}

function isWrappingKey(value: unknown): value is CryptoKey {
  if (typeof value !== "object" || value === null) return false;
  const key = value as {
    readonly type?: unknown;
    readonly extractable?: unknown;
    readonly algorithm?: { readonly name?: unknown; readonly length?: unknown };
    readonly usages?: unknown;
  };
  return (
    key.type === "secret" &&
    key.extractable === false &&
    key.algorithm?.name === WRAP_ALGORITHM &&
    key.algorithm.length === WRAP_KEY_BITS &&
    Array.isArray(key.usages) &&
    key.usages.includes("decrypt")
  );
}

/**
 * Validates the two stored fields without using them. An extractable key is
 * rejected: a record that announces its own key material is not one this
 * client wrote, and accepting it would let a copied record reveal the secret.
 */
export function parseSealedAccountSecret(value: unknown): SealedAccountSecret {
  if (!isRecord(value)) {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret is malformed.");
  }
  const wrapped = value.wrappedSecret;
  if (!isRecord(wrapped) || wrapped.v !== WRAPPED_SECRET_VERSION) {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret is malformed.");
  }
  if (typeof wrapped.iv !== "string" || typeof wrapped.ct !== "string") {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret is malformed.");
  }
  const wrappedSecret: WrappedAccountSecret = {
    v: WRAPPED_SECRET_VERSION,
    iv: wrapped.iv,
    ct: wrapped.ct
  };
  // Validate both encodings now, so a bad length fails before any decrypt.
  decodeBase64Url(wrappedSecret.iv, WRAP_IV_BYTES);
  decodeBase64Url(wrappedSecret.ct, WRAPPED_SECRET_BYTES);
  if (!isWrappingKey(value.wrappingKey)) {
    throw new AccountSecretWrapError("invalid", "The wrapping key is not usable.");
  }
  return { wrappedSecret, wrappingKey: value.wrappingKey };
}

export interface WrapAccountSecretInput {
  readonly userId: string;
  readonly accountSecret: Uint8Array;
  /** Test injection point; defaults to the global WebCrypto scope. */
  readonly scope?: unknown;
}

/** Seals the Account Secret under a fresh non-extractable AES-GCM key. */
export async function wrapAccountSecret(
  input: WrapAccountSecretInput
): Promise<SealedAccountSecret> {
  const scope = input.scope ?? globalThis;
  const subtle = subtleOf(scope);
  if (input.accountSecret.length !== ACCOUNT_SECRET_BYTES) {
    throw new AccountSecretWrapError("invalid", "The Account Secret has the wrong length.");
  }
  const crypto = cryptoScope(scope);
  if (typeof crypto?.getRandomValues !== "function") {
    throw new AccountSecretWrapError("unavailable", "Secure random generation is unavailable.");
  }

  const iv = new Uint8Array(WRAP_IV_BYTES);
  crypto.getRandomValues(iv);
  // `extractable: false` makes `exportKey` and `wrapKey` fail on this handle:
  // script can use the key but cannot read it. It does not stop a copied
  // profile from using it; see the module header.
  const key = (await subtle.generateKey({ name: WRAP_ALGORITHM, length: WRAP_KEY_BITS }, false, [
    "encrypt",
    "decrypt"
  ])) as CryptoKey;
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      { name: WRAP_ALGORITHM, iv, additionalData: associatedData(input.userId) },
      key,
      Uint8Array.from(input.accountSecret)
    )
  );
  if (ciphertext.length !== WRAPPED_SECRET_BYTES) {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret has the wrong length.");
  }
  return {
    wrappedSecret: { v: WRAPPED_SECRET_VERSION, iv: toBase64Url(iv), ct: toBase64Url(ciphertext) },
    wrappingKey: key
  };
}

export interface OpenSealedAccountSecretInput {
  readonly userId: string;
  readonly sealed: SealedAccountSecret;
  /** Test injection point; defaults to the global WebCrypto scope. */
  readonly scope?: unknown;
}

/**
 * Opens a sealed Account Secret. A wrong account, a foreign key, a corrupted
 * ciphertext and a lost key store all fail the same way: no secret is
 * returned, and the caller must treat the record as unreadable rather than
 * creating a new owner over it.
 */
export async function openSealedAccountSecret(
  input: OpenSealedAccountSecretInput
): Promise<Uint8Array> {
  const subtle = subtleOf(input.scope ?? globalThis);
  const iv = decodeBase64Url(input.sealed.wrappedSecret.iv, WRAP_IV_BYTES);
  const ciphertext = decodeBase64Url(input.sealed.wrappedSecret.ct, WRAPPED_SECRET_BYTES);

  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await subtle.decrypt(
        { name: WRAP_ALGORITHM, iv, additionalData: associatedData(input.userId) },
        input.sealed.wrappingKey,
        ciphertext
      )
    );
  } catch {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret could not be opened.");
  }
  if (plaintext.length !== ACCOUNT_SECRET_BYTES) {
    throw new AccountSecretWrapError("invalid", "The sealed Account Secret has the wrong length.");
  }
  return plaintext;
}

/** Constant-time equality for the read-back check that gates a migration. */
export function accountSecretBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return bytesEqual(left, right);
}
