/**
 * Account Secret, recovery key, and envelope v1.
 *
 * The recovery key is a user-held random 256-bit value. It never unlocks chat
 * content directly: it derives an envelope locator and a KEK that opens the
 * opaque account envelope on the relay. The envelope contains the random
 * Account Secret, and the Account Secret derives the Evolu owner, the account
 * signing key, and the relay auth key.
 *
 * This module is pure: no network, no storage, no logging. The only randomness
 * is injected so tests can use fixed seeds. The envelope layout is fixed by the
 * M0 service contract; changing it requires a new envelope version.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { argon2id } from "@noble/hashes/argon2";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

export const ACCOUNT_SECRET_BYTES = 32;
export const RECOVERY_KEY_BYTES = 32;
export const RECOVERY_KEY_CHECKSUM_BYTES = 4;
export const RECOVERY_KEY_PAYLOAD_BYTES = RECOVERY_KEY_BYTES + RECOVERY_KEY_CHECKSUM_BYTES;

export const ENVELOPE_VERSION = 1;
export const ENVELOPE_KDF_ARGON2ID = 1;
export const ARGON2_SALT_BYTES = 16;
export const ARGON2_M = 19_456;
export const ARGON2_T = 2;
export const ARGON2_P = 1;
export const ENVELOPE_LOCATOR_BYTES = 32;
export const ENVELOPE_NONCE_BYTES = 24;
export const ENVELOPE_TAG_BYTES = 16;

/** version(1) + kdfId(1) + salt(16) + m(4) + t(4) + p(1) + locator(32). */
export const ENVELOPE_HEADER_BYTES = 59;
/** header(59) + nonce(24) + ciphertext(32) + tag(16). */
export const ENVELOPE_BYTES = 131;

export const LOCATOR_INFO = new TextEncoder().encode("envelope-locator/v1");
export const OWNER_SECRET_INFO = new TextEncoder().encode("evolu-owner/v1");
export const ACCOUNT_SIGNING_INFO = new TextEncoder().encode("account-signing/v1");
export const RELAY_AUTH_INFO = new TextEncoder().encode("relay-auth/v1");
export const TINFOIL_CACHE_INFO = new TextEncoder().encode("confide/tinfoil-cache-secret/v1");

const ZERO_SALT = new Uint8Array(32);
const CHECKSUM_DOMAIN = Uint8Array.of(0x01);
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX = new Map<string, number>(
  Array.from(BASE58_ALPHABET, (character, index) => [character, index])
);

export type AccountSecretErrorCode =
  | "invalid-account-secret"
  | "invalid-recovery-key"
  | "checksum"
  | "invalid-envelope"
  | "unsupported-version"
  | "unsupported-kdf"
  | "wrong-key"
  | "tampered-header";

export class AccountSecretError extends Error {
  readonly code: AccountSecretErrorCode;

  constructor(code: AccountSecretErrorCode, message: string) {
    super(message);
    this.name = "AccountSecretError";
    this.code = code;
  }
}

export type RandomBytes = (length: number) => Uint8Array;

function secureRandomBytes(length: number): Uint8Array {
  const output = new Uint8Array(length);
  globalThis.crypto.getRandomValues(output);
  return output;
}

export function generateAccountSecret(randomBytes: RandomBytes = secureRandomBytes): Uint8Array {
  return copyOf(randomBytes(ACCOUNT_SECRET_BYTES));
}

export function generateRecoveryKey(randomBytes: RandomBytes = secureRandomBytes): Uint8Array {
  return copyOf(randomBytes(RECOVERY_KEY_BYTES));
}

function copyOf(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(bytes);
}

export function assertAccountSecret(accountSecret: Uint8Array): Uint8Array {
  if (accountSecret.length !== ACCOUNT_SECRET_BYTES) {
    throw new AccountSecretError("invalid-account-secret", "The account key has the wrong length.");
  }
  return accountSecret;
}

export function assertRecoveryKey(recoveryKey: Uint8Array): Uint8Array {
  if (recoveryKey.length !== RECOVERY_KEY_BYTES) {
    throw new AccountSecretError("invalid-recovery-key", "The recovery key has the wrong length.");
  }
  return recoveryKey;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Base58, Bitcoin alphabet. Leading zero bytes become leading "1"s. */
export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;

  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);

  let encoded = "";
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = BASE58_ALPHABET[remainder]! + encoded;
    value /= 58n;
  }
  return "1".repeat(zeros) + encoded;
}

export function base58Decode(value: string): Uint8Array {
  if (value.length === 0) {
    throw new AccountSecretError("invalid-recovery-key", "The recovery key is empty.");
  }

  let zeros = 0;
  while (zeros < value.length && value[zeros] === "1") zeros += 1;

  let decoded = 0n;
  for (const character of value) {
    const digit = BASE58_INDEX.get(character);
    if (digit === undefined) {
      throw new AccountSecretError(
        "invalid-recovery-key",
        "The recovery key has an invalid character."
      );
    }
    decoded = decoded * 58n + BigInt(digit);
  }

  const body: number[] = [];
  while (decoded > 0n) {
    body.unshift(Number(decoded & 0xffn));
    decoded >>= 8n;
  }

  const output = new Uint8Array(zeros + body.length);
  output.set(body, zeros);
  return output;
}

function recoveryKeyChecksum(key: Uint8Array): Uint8Array {
  return sha256(concatBytes(CHECKSUM_DOMAIN, assertRecoveryKey(key))).slice(
    0,
    RECOVERY_KEY_CHECKSUM_BYTES
  );
}

/** 32 key bytes followed by the first four bytes of SHA-256(0x01 || key). */
export function encodeRecoveryKey(key: Uint8Array): string {
  return base58Encode(concatBytes(assertRecoveryKey(key), recoveryKeyChecksum(key)));
}

/**
 * Decodes the grouped display form. The checksum is verified before any KDF
 * work, so a typo never reaches Argon2id.
 */
export function decodeRecoveryKey(text: string): Uint8Array {
  const compact = text.replace(/\s+/g, "");
  if (compact === "") {
    throw new AccountSecretError("invalid-recovery-key", "Enter a recovery key first.");
  }
  const payload = base58Decode(compact);
  if (payload.length !== RECOVERY_KEY_PAYLOAD_BYTES) {
    throw new AccountSecretError("invalid-recovery-key", "That recovery key has the wrong length.");
  }
  const key = payload.slice(0, RECOVERY_KEY_BYTES);
  const expected = recoveryKeyChecksum(key);
  const actual = payload.slice(RECOVERY_KEY_BYTES);
  let difference = 0;
  for (let index = 0; index < RECOVERY_KEY_CHECKSUM_BYTES; index += 1) {
    difference |= expected[index]! ^ actual[index]!;
  }
  if (difference !== 0) {
    throw new AccountSecretError(
      "checksum",
      "That recovery key isn't valid. Check it and try again."
    );
  }
  return key;
}

/** Groups the base58 form in four-character blocks for display. */
export function formatRecoveryKey(encoded: string): string {
  return encoded.replace(/(.{4})/g, "$1 ").trim();
}

export function deriveLocatorBytes(recoveryKey: Uint8Array): Uint8Array {
  return hkdf(sha256, assertRecoveryKey(recoveryKey), ZERO_SALT, LOCATOR_INFO, 32);
}

/** 43-character unpadded base64url. Only this value and the sealed bytes leave. */
export function deriveLocator(recoveryKey: Uint8Array): string {
  return toBase64Url(deriveLocatorBytes(recoveryKey));
}

export function deriveOwnerSecret(accountSecret: Uint8Array): Uint8Array {
  return hkdf(sha256, assertAccountSecret(accountSecret), ZERO_SALT, OWNER_SECRET_INFO, 32);
}

export function deriveAccountSigningKey(accountSecret: Uint8Array): Uint8Array {
  return hkdf(sha256, assertAccountSecret(accountSecret), ZERO_SALT, ACCOUNT_SIGNING_INFO, 32);
}

export function deriveRelayAuthKey(accountSecret: Uint8Array): Uint8Array {
  return hkdf(sha256, assertAccountSecret(accountSecret), ZERO_SALT, RELAY_AUTH_INFO, 32);
}

/**
 * Derives the Tinfoil prompt-cache namespace: 64 lowercase hex characters. The
 * intermediate bytes are zeroed after encoding; only the hex string leaves.
 */
export function deriveTinfoilCacheSecret(accountSecret: Uint8Array): string {
  const derived = hkdf(
    sha256,
    assertAccountSecret(accountSecret),
    ZERO_SALT,
    TINFOIL_CACHE_INFO,
    32
  );
  try {
    return bytesToHex(derived);
  } finally {
    derived.fill(0);
  }
}

export interface EnvelopeHeader {
  readonly version: number;
  readonly kdfId: number;
  readonly salt: Uint8Array;
  readonly m: number;
  readonly t: number;
  readonly p: number;
  readonly locator: Uint8Array;
}

export interface ParsedEnvelope {
  readonly header: EnvelopeHeader;
  /** Bytes 0..58, the AEAD associated data. */
  readonly aad: Uint8Array;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export function serializeEnvelopeHeader(header: EnvelopeHeader): Uint8Array {
  if (header.version !== ENVELOPE_VERSION) {
    throw new AccountSecretError(
      "unsupported-version",
      "Unsupported encrypted account data version."
    );
  }
  if (header.kdfId !== ENVELOPE_KDF_ARGON2ID) {
    throw new AccountSecretError(
      "unsupported-kdf",
      "Unsupported encrypted account data encryption method."
    );
  }
  if (header.salt.length !== ARGON2_SALT_BYTES) {
    throw new AccountSecretError("tampered-header", "Invalid encrypted account data salt length.");
  }
  if (header.locator.length !== ENVELOPE_LOCATOR_BYTES) {
    throw new AccountSecretError(
      "tampered-header",
      "Invalid encrypted account data identifier length."
    );
  }
  if (!Number.isInteger(header.m) || header.m <= 0 || header.m > 0xffff_ffff) {
    throw new AccountSecretError("tampered-header", "Invalid Argon2 memory cost.");
  }
  if (!Number.isInteger(header.t) || header.t <= 0 || header.t > 0xffff_ffff) {
    throw new AccountSecretError("tampered-header", "Invalid Argon2 time cost.");
  }
  if (!Number.isInteger(header.p) || header.p <= 0 || header.p > 0xff) {
    throw new AccountSecretError("tampered-header", "Invalid Argon2 parallelism.");
  }

  const output = new Uint8Array(ENVELOPE_HEADER_BYTES);
  const view = new DataView(output.buffer);
  output[0] = header.version;
  output[1] = header.kdfId;
  output.set(header.salt, 2);
  view.setUint32(18, header.m, false);
  view.setUint32(22, header.t, false);
  output[26] = header.p;
  output.set(header.locator, 27);
  return output;
}

export function parseEnvelopeHeader(bytes: Uint8Array): EnvelopeHeader {
  if (bytes.length < ENVELOPE_HEADER_BYTES) {
    throw new AccountSecretError("invalid-envelope", "The encrypted account data is too short.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[0]!;
  if (version !== ENVELOPE_VERSION) {
    throw new AccountSecretError(
      "unsupported-version",
      "Unsupported encrypted account data version."
    );
  }
  const kdfId = bytes[1]!;
  if (kdfId !== ENVELOPE_KDF_ARGON2ID) {
    throw new AccountSecretError(
      "unsupported-kdf",
      "Unsupported encrypted account data encryption method."
    );
  }
  const header: EnvelopeHeader = {
    version,
    kdfId,
    salt: bytes.slice(2, 18),
    m: view.getUint32(18, false),
    t: view.getUint32(22, false),
    p: bytes[26]!,
    locator: bytes.slice(27, 59)
  };
  // Reuse the serializer's range checks without re-serializing the caller's
  // bytes. A malformed header must fail before any Argon2id work.
  serializeEnvelopeHeader(header);
  return header;
}

export function parseEnvelope(envelope: Uint8Array): ParsedEnvelope {
  if (envelope.length !== ENVELOPE_BYTES) {
    throw new AccountSecretError(
      "invalid-envelope",
      `Encrypted account data v1 must be exactly ${ENVELOPE_BYTES} bytes.`
    );
  }
  const header = parseEnvelopeHeader(envelope);
  return {
    header,
    aad: envelope.slice(0, ENVELOPE_HEADER_BYTES),
    nonce: envelope.slice(ENVELOPE_HEADER_BYTES, ENVELOPE_HEADER_BYTES + ENVELOPE_NONCE_BYTES),
    ciphertext: envelope.slice(ENVELOPE_HEADER_BYTES + ENVELOPE_NONCE_BYTES)
  };
}

export interface KdfParams {
  readonly salt: Uint8Array;
  readonly m: number;
  readonly t: number;
  readonly p: number;
  readonly kdfId?: number;
}

/** Argon2id(password = raw recovery-key bytes, salt/params from the header). */
export function deriveKek(recoveryKey: Uint8Array, params: KdfParams): Uint8Array {
  assertRecoveryKey(recoveryKey);
  if ((params.kdfId ?? ENVELOPE_KDF_ARGON2ID) !== ENVELOPE_KDF_ARGON2ID) {
    throw new AccountSecretError(
      "unsupported-kdf",
      "Unsupported encrypted account data encryption method."
    );
  }
  if (params.salt.length !== ARGON2_SALT_BYTES) {
    throw new AccountSecretError("tampered-header", "Invalid encrypted account data salt length.");
  }
  return argon2id(recoveryKey, params.salt, {
    m: params.m,
    t: params.t,
    p: params.p,
    dkLen: 32
  });
}

export interface SealEnvelopeInput {
  readonly accountSecret: Uint8Array;
  readonly recoveryKey: Uint8Array;
  readonly salt?: Uint8Array;
  readonly nonce?: Uint8Array;
  readonly m?: number;
  readonly t?: number;
  readonly p?: number;
}

export function sealEnvelope(
  input: SealEnvelopeInput,
  randomBytes = secureRandomBytes
): Uint8Array {
  const accountSecret = assertAccountSecret(input.accountSecret);
  const recoveryKey = assertRecoveryKey(input.recoveryKey);
  const salt = input.salt === undefined ? randomBytes(ARGON2_SALT_BYTES) : copyOf(input.salt);
  const nonce = input.nonce === undefined ? randomBytes(ENVELOPE_NONCE_BYTES) : copyOf(input.nonce);
  if (salt.length !== ARGON2_SALT_BYTES) {
    throw new AccountSecretError("tampered-header", "Invalid encrypted account data salt length.");
  }
  if (nonce.length !== ENVELOPE_NONCE_BYTES) {
    throw new AccountSecretError(
      "invalid-envelope",
      "Invalid encrypted account data nonce length."
    );
  }

  const header = serializeEnvelopeHeader({
    version: ENVELOPE_VERSION,
    kdfId: ENVELOPE_KDF_ARGON2ID,
    salt,
    m: input.m ?? ARGON2_M,
    t: input.t ?? ARGON2_T,
    p: input.p ?? ARGON2_P,
    locator: deriveLocatorBytes(recoveryKey)
  });
  const kek = deriveKek(recoveryKey, {
    salt,
    m: input.m ?? ARGON2_M,
    t: input.t ?? ARGON2_T,
    p: input.p ?? ARGON2_P
  });
  const ciphertext = xchacha20poly1305(kek, nonce, header).encrypt(accountSecret);

  return concatBytes(header, nonce, ciphertext);
}

/**
 * Opens the highest envelope version supplied by the caller. Wrong-key and
 * header-tamper failures are distinct only where they can be: an invalid
 * version/KDF/header fails before the AEAD; a valid-looking header with the
 * wrong key fails the AEAD.
 */
export function openEnvelope(envelope: Uint8Array, recoveryKey: Uint8Array): Uint8Array {
  const parsed = parseEnvelope(envelope);
  const kek = deriveKek(recoveryKey, parsed.header);
  let accountSecret: Uint8Array;
  try {
    accountSecret = xchacha20poly1305(kek, parsed.nonce, parsed.aad).decrypt(parsed.ciphertext);
  } catch {
    throw new AccountSecretError(
      "wrong-key",
      "That recovery key does not unlock the saved account data."
    );
  }
  if (accountSecret.length !== ACCOUNT_SECRET_BYTES) {
    throw new AccountSecretError(
      "invalid-envelope",
      "The encrypted account data did not contain an Account Secret."
    );
  }
  const expectedLocator = deriveLocatorBytes(recoveryKey);
  if (!bytesEqual(expectedLocator, parsed.header.locator)) {
    throw new AccountSecretError(
      "tampered-header",
      "The encrypted account data header doesn't match its identifier."
    );
  }
  return accountSecret;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}
