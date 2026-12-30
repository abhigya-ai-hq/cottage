/**
 * End-to-end cryptography for the phone remote-control protocol.
 *
 * Pure TypeScript module: no network, storage, logging, React or Tauri imports.
 * The byte layout matches the Rust control core:
 * - X25519 (RFC 7748), 32-byte little-endian keys.
 * - SHA-256 and HKDF-SHA256.
 * - AES-256-GCM with a 12-byte nonce and 16-byte tag appended to ciphertext.
 *
 * Handshake key schedule:
 *   es = X25519(initiator ephemeral, responder static)
 *   ss = X25519(initiator static, responder static)
 *   ee = X25519(initiator ephemeral, responder ephemeral)
 *   se = X25519(responder ephemeral, initiator static)
 *   ikm = es || ss || ee || se (128 bytes)
 *   salt = SHA256(UTF8("confide-control-v1|" + initiatorDeviceId + "|" + responderDeviceId))
 *   info = UTF8("confide-control/session/v1")
 *   okm = HKDF-SHA256(ikm, salt, info, 64)
 *   key_i2r = okm[0..32], key_r2i = okm[32..64]
 *
 * AES-GCM AAD (UTF-8 bytes):
 *   "confide-control-v1|" + senderDeviceId + "|" + receiverDeviceId + "|" + decimal(seq)
 */

import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes as nobleRandomBytes } from "@noble/hashes/utils.js";

export const CONTROL_KEY_BYTES = 32;
export const CONTROL_NONCE_BYTES = 12;
export const CONTROL_TAG_BYTES = 16;
export const CONTROL_PUBLIC_KEY_CHARS = 43;
export const CONTROL_DOMAIN = "confide-control-v1";
export const CONTROL_SESSION_INFO = "confide-control/session/v1";

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export type ControlCryptoErrorCode =
  | "invalid_encoding"
  | "invalid_key"
  | "invalid_nonce"
  | "invalid_sequence"
  | "invalid_device_id"
  | "low_order"
  | "encryption_failed"
  | "decryption_failed"
  | "random_source";

export class ControlCryptoError extends Error {
  readonly code: ControlCryptoErrorCode;

  constructor(code: ControlCryptoErrorCode, message: string) {
    super(message);
    this.name = "ControlCryptoError";
    this.code = code;
  }
}

export type ControlRandomSource = (length: number) => Uint8Array;

export function defaultRandomBytes(length: number): Uint8Array {
  return nobleRandomBytes(length);
}

function randomBytesOf(random: ControlRandomSource, length: number): Uint8Array {
  let bytes: unknown;
  try {
    bytes = random(length);
  } catch {
    throw new ControlCryptoError("random_source", "Random source failed.");
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
    throw new ControlCryptoError("random_source", "Random source returned the wrong length.");
  }
  return Uint8Array.from(bytes);
}

export function utf8Encode(value: string): Uint8Array {
  return UTF8_ENCODER.encode(value);
}

export function utf8Decode(bytes: Uint8Array): string {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    throw new ControlCryptoError("invalid_encoding", "Invalid UTF-8 value.");
  }
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < a.byteLength; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

/** Encodes bytes as unpadded base64url. */
export function base64UrlEncode(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) {
    throw new ControlCryptoError("invalid_encoding", "Invalid base64url input.");
  }
  let binary = "";
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes canonical unpadded base64url, optionally requiring an exact byte length. */
export function base64UrlDecode(value: string, expectedBytes?: number): Uint8Array {
  if (typeof value !== "string" || !BASE64URL_RE.test(value) || value.length % 4 === 1) {
    throw new ControlCryptoError("invalid_encoding", "Invalid base64url value.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new ControlCryptoError("invalid_encoding", "Invalid base64url value.");
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (base64UrlEncode(bytes) !== value) {
    throw new ControlCryptoError("invalid_encoding", "Non-canonical base64url value.");
  }
  if (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) {
    throw new ControlCryptoError("invalid_encoding", "Invalid base64url byte length.");
  }
  return bytes;
}

/** Encodes a JSON value as unpadded base64url of its UTF-8 bytes. */
export function base64UrlEncodeJson(value: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new ControlCryptoError("invalid_encoding", "Value is not JSON serializable.");
  }
  if (text === undefined) {
    throw new ControlCryptoError("invalid_encoding", "Value is not JSON serializable.");
  }
  return base64UrlEncode(utf8Encode(text));
}

/** Decodes unpadded base64url of UTF-8 JSON. */
export function base64UrlDecodeJson(value: string): unknown {
  return parseJsonText(utf8Decode(base64UrlDecode(value)));
}

/** Parses JSON text, mapping syntax errors to a typed crypto error. */
export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ControlCryptoError("invalid_encoding", "Invalid JSON value.");
  }
}

/** 32-byte raw public key as unpadded base64url (43 chars). */
export function encodeControlPublicKey(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== CONTROL_KEY_BYTES) {
    throw new ControlCryptoError("invalid_key", "Control public key must be 32 bytes.");
  }
  return base64UrlEncode(publicKey);
}

/** Parses a 43-char base64url public key; returns null for any invalid value. */
export function parseControlPublicKey(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length !== CONTROL_PUBLIC_KEY_CHARS) return null;
  try {
    return base64UrlDecode(value, CONTROL_KEY_BYTES);
  } catch {
    return null;
  }
}

/** Accepts raw 32-byte private key material or its unpadded base64url encoding. */
export function parseControlPrivateKey(value: Uint8Array | string): Uint8Array {
  if (value instanceof Uint8Array) {
    if (value.byteLength !== CONTROL_KEY_BYTES) {
      throw new ControlCryptoError("invalid_key", "Control private key must be 32 bytes.");
    }
    return Uint8Array.from(value);
  }
  if (typeof value !== "string") {
    throw new ControlCryptoError("invalid_key", "Control private key must be 32 bytes.");
  }
  try {
    return base64UrlDecode(value, CONTROL_KEY_BYTES);
  } catch {
    throw new ControlCryptoError("invalid_key", "Control private key must be 32 bytes.");
  }
}

function assertKeyBytes(value: Uint8Array, label: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength !== CONTROL_KEY_BYTES) {
    throw new ControlCryptoError("invalid_key", `${label} must be 32 bytes.`);
  }
  return value;
}

function assertDeviceId(value: string, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 100) {
    throw new ControlCryptoError("invalid_device_id", `Invalid ${label}.`);
  }
  return value;
}

/** X25519 public key for a 32-byte secret key. */
export function x25519PublicKey(privateKey: Uint8Array): Uint8Array {
  const secret = assertKeyBytes(privateKey, "X25519 private key");
  try {
    return Uint8Array.from(x25519.getPublicKey(secret));
  } catch {
    throw new ControlCryptoError("invalid_key", "Invalid X25519 private key.");
  }
}

/** X25519 shared secret; rejects malformed keys, low-order points and all-zero outputs. */
export function x25519SharedSecret(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  const secret = assertKeyBytes(privateKey, "X25519 private key");
  const peer = assertKeyBytes(publicKey, "X25519 public key");
  let shared: Uint8Array;
  try {
    shared = Uint8Array.from(x25519.getSharedSecret(secret, peer));
  } catch {
    throw new ControlCryptoError("low_order", "X25519 shared secret is rejected.");
  }
  if (shared.byteLength !== CONTROL_KEY_BYTES || shared.every((byte) => byte === 0)) {
    throw new ControlCryptoError("low_order", "X25519 shared secret is rejected.");
  }
  return shared;
}

/** Generates an X25519 key pair from the injected random source. */
export function x25519GenerateKeyPair(random: ControlRandomSource = defaultRandomBytes): {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
} {
  const privateKey = randomBytesOf(random, CONTROL_KEY_BYTES);
  return { privateKey, publicKey: x25519PublicKey(privateKey) };
}

export interface ControlSessionKeys {
  readonly keyI2R: Uint8Array;
  readonly keyR2I: Uint8Array;
}

export interface ControlHandshakeDh {
  readonly es: Uint8Array;
  readonly ss: Uint8Array;
  readonly ee: Uint8Array;
  readonly se: Uint8Array;
  readonly initiatorDeviceId: string;
  readonly responderDeviceId: string;
}

export function controlHandshakeSalt(
  initiatorDeviceId: string,
  responderDeviceId: string
): Uint8Array {
  assertDeviceId(initiatorDeviceId, "initiator device id");
  assertDeviceId(responderDeviceId, "responder device id");
  return sha256(utf8Encode(`${CONTROL_DOMAIN}|${initiatorDeviceId}|${responderDeviceId}`));
}

/** Derives the directional session keys from the four DH outputs in contract order. */
export function deriveControlSessionKeysFromDh(input: ControlHandshakeDh): ControlSessionKeys {
  const es = assertKeyBytes(input.es, "es");
  const ss = assertKeyBytes(input.ss, "ss");
  const ee = assertKeyBytes(input.ee, "ee");
  const se = assertKeyBytes(input.se, "se");
  const ikm = concatBytes(es, ss, ee, se);
  const salt = controlHandshakeSalt(input.initiatorDeviceId, input.responderDeviceId);
  const okm = hkdf(sha256, ikm, salt, utf8Encode(CONTROL_SESSION_INFO), 64);
  if (okm.byteLength !== 64) {
    throw new ControlCryptoError("invalid_key", "HKDF returned the wrong length.");
  }
  return {
    keyI2R: Uint8Array.from(okm.subarray(0, 32)),
    keyR2I: Uint8Array.from(okm.subarray(32, 64))
  };
}

export interface InitiatorHandshakeInput {
  readonly initiatorStaticSecret: Uint8Array;
  readonly initiatorEphemeralSecret: Uint8Array;
  readonly responderStaticPublic: Uint8Array;
  readonly responderEphemeralPublic: Uint8Array;
  readonly initiatorDeviceId: string;
  readonly responderDeviceId: string;
}

/** Initiator-side key schedule (controller). */
export function deriveInitiatorControlKeys(input: InitiatorHandshakeInput): ControlSessionKeys {
  const es = x25519SharedSecret(input.initiatorEphemeralSecret, input.responderStaticPublic);
  const ss = x25519SharedSecret(input.initiatorStaticSecret, input.responderStaticPublic);
  const ee = x25519SharedSecret(input.initiatorEphemeralSecret, input.responderEphemeralPublic);
  const se = x25519SharedSecret(input.initiatorStaticSecret, input.responderEphemeralPublic);
  return deriveControlSessionKeysFromDh({
    es,
    ss,
    ee,
    se,
    initiatorDeviceId: input.initiatorDeviceId,
    responderDeviceId: input.responderDeviceId
  });
}

export interface ResponderHandshakeInput {
  readonly responderStaticSecret: Uint8Array;
  readonly responderEphemeralSecret: Uint8Array;
  readonly initiatorStaticPublic: Uint8Array;
  readonly initiatorEphemeralPublic: Uint8Array;
  readonly initiatorDeviceId: string;
  readonly responderDeviceId: string;
}

/** Responder-side key schedule (host). */
export function deriveResponderControlKeys(input: ResponderHandshakeInput): ControlSessionKeys {
  const es = x25519SharedSecret(input.responderStaticSecret, input.initiatorEphemeralPublic);
  const ss = x25519SharedSecret(input.responderStaticSecret, input.initiatorStaticPublic);
  const ee = x25519SharedSecret(input.responderEphemeralSecret, input.initiatorEphemeralPublic);
  const se = x25519SharedSecret(input.responderEphemeralSecret, input.initiatorStaticPublic);
  return deriveControlSessionKeysFromDh({
    es,
    ss,
    ee,
    se,
    initiatorDeviceId: input.initiatorDeviceId,
    responderDeviceId: input.responderDeviceId
  });
}

/** AES-GCM AAD bytes: "confide-control-v1|sender|receiver|decimal(seq)". */
export function controlAad(
  senderDeviceId: string,
  receiverDeviceId: string,
  seq: number
): Uint8Array {
  assertDeviceId(senderDeviceId, "sender device id");
  assertDeviceId(receiverDeviceId, "receiver device id");
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new ControlCryptoError("invalid_sequence", "Sequence must be a positive safe integer.");
  }
  return utf8Encode(`${CONTROL_DOMAIN}|${senderDeviceId}|${receiverDeviceId}|${String(seq)}`);
}

function assertNonce(nonce: Uint8Array): Uint8Array {
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== CONTROL_NONCE_BYTES) {
    throw new ControlCryptoError("invalid_nonce", "AES-GCM nonce must be 12 bytes.");
  }
  return nonce;
}

export interface SealControlPayloadInput {
  readonly key: Uint8Array;
  readonly nonce: Uint8Array;
  readonly senderDeviceId: string;
  readonly receiverDeviceId: string;
  readonly seq: number;
  readonly plaintext: Uint8Array;
}

/** Encrypts with AES-256-GCM; returns ciphertext || 16-byte tag. */
export function sealControlPayload(input: SealControlPayloadInput): Uint8Array {
  const key = assertKeyBytes(input.key, "AES key");
  const nonce = assertNonce(input.nonce);
  if (!(input.plaintext instanceof Uint8Array)) {
    throw new ControlCryptoError("encryption_failed", "Plaintext must be bytes.");
  }
  const aad = controlAad(input.senderDeviceId, input.receiverDeviceId, input.seq);
  try {
    return Uint8Array.from(gcm(key, nonce, aad).encrypt(input.plaintext));
  } catch {
    throw new ControlCryptoError("encryption_failed", "Failed to encrypt control payload.");
  }
}

export interface OpenControlPayloadInput {
  readonly key: Uint8Array;
  readonly nonce: Uint8Array;
  readonly senderDeviceId: string;
  readonly receiverDeviceId: string;
  readonly seq: number;
  readonly ciphertext: Uint8Array;
}

/** Opens ciphertext || tag with AES-256-GCM and the given AAD; throws on any failure. */
export function openControlPayload(input: OpenControlPayloadInput): Uint8Array {
  const key = assertKeyBytes(input.key, "AES key");
  const nonce = assertNonce(input.nonce);
  if (
    !(input.ciphertext instanceof Uint8Array) ||
    input.ciphertext.byteLength < CONTROL_TAG_BYTES
  ) {
    throw new ControlCryptoError("decryption_failed", "Control payload authentication failed.");
  }
  const aad = controlAad(input.senderDeviceId, input.receiverDeviceId, input.seq);
  try {
    return Uint8Array.from(gcm(key, nonce, aad).decrypt(input.ciphertext));
  } catch {
    throw new ControlCryptoError("decryption_failed", "Control payload authentication failed.");
  }
}

export function randomControlNonce(random: ControlRandomSource = defaultRandomBytes): Uint8Array {
  return randomBytesOf(random, CONTROL_NONCE_BYTES);
}
