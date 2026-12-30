/**
 * Device-linking protocol, pure layer.
 *
 * The new device (initiator) has no Account Secret yet. It creates a
 * short-lived link session, shows a QR and a 6-digit code, and waits to receive
 * the secret. The current device (joiner) owns the Account Secret; it scans the
 * QR or types the code, joins the session, and seals the secret only after the
 * users have compared the match phrase or the key confirmations have matched,
 * depending on the path.
 *
 * Both sides derive the same key with HKDF over the X25519 shared secret, and
 * the current device seals the 32-byte Account Secret with XChaCha20-Poly1305.
 * The relay only ever sees public keys and ciphertext.
 *
 * Version 1 binds the session id and both ephemeral public keys into a 12-word
 * BIP39 phrase (132 bits), not a short numeric code: a malicious relay can
 * choose public keys and grind a short checksum until both devices show the
 * same value, and 132 bits makes that search infeasible inside the 120-second
 * session. Version 1 shows that phrase on both paths.
 *
 * Version 2 keeps the same exchange shape but binds a fresh 16-byte QR token
 * into the key derivation and requires a token proof when the scanner joins, so
 * the relay cannot swap the presenter key or forge a QR join. It also exchanges
 * key-confirmation tags in both directions: the scanner confirms first, then
 * the presenter confirms back, so the host scanner never seals before the
 * presenter has confirmed the derived key. That confirmation fixes ordering
 * only; it does not prove which key the presenter holds on the typed path.
 * Version 2 shows a five-word
 * (55-bit) phrase on the typed path: four words is only 44 bits and a relay
 * could grind a collision inside the session. The phrase is not mandatory on
 * both paths, because the QR path carries the token and both confirmation tags,
 * so the screens show no phrase there; the prepared value still carries one.
 * The v1 exports remain unchanged so an older peer still works, and the caller
 * refuses a version mix.
 *
 * Role names describe the screen, not the device: the presenter shows the QR
 * or the typed code and the scanner reads it. Whichever device already holds
 * the Account Secret seals it (the host) and the other receives it (the guest).
 * On a guest-presents session the host is the scanner, so the scanner must not
 * seal before the presenter has confirmed.
 *
 * Version 2 walkthrough, typed ("code") path:
 *   1. The presenter creates the session and its key pair and shows the code.
 *   2. The scanner looks the code up, joins with its public key and
 *      `keyConfirm`, and both sides derive the key.
 *   3. Both screens show the same five words and the user compares them.
 *   4. The host confirms sending the secret and the guest confirms storing it.
 *      Only then does the host call releaseLinkSecret and post the nonce and
 *      ciphertext, and only then does the guest call openAccountSecret.
 *
 * Version 2 walkthrough, QR path:
 *   1. The presenter creates the session, its key pair, and the 16-byte token,
 *      and shows the QR.
 *   2. The scanner decodes the QR and joins with its public key, the join proof,
 *      and `keyConfirm`.
 *   3. The presenter verifies the join proof and `keyConfirm`, posts
 *      `linkPresenterConfirm` to `/link/confirm`, and waits for the relay's 200.
 *   4. The scanner waits for `presenterConfirm` and verifies it before calling
 *      releaseLinkSecret (host) or openAccountSecret (guest). No words are shown
 *      on this path.
 *
 * Version 1 keeps the unilateral flow: the initiator derives and shows the
 * 12-word phrase after the joiner joins, the joiner shows the same phrase, and
 * the joiner releases the secret only after the user confirms; the phrase is
 * shown on both paths.
 *
 * This module is pure: no network, no storage, no logging. Randomness is
 * injected so tests can use fixed seeds. Error messages never include key
 * material, the Account Secret, or the link code.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { LINK_MATCH_WORDLIST } from "./wordlist";

export const LINK_QR_SCHEME = "cottage://link";
export const LINK_TTL_MS = 120_000;
export const LINK_QR_VERSION = 1;
export const LINK_QR_VERSION_V2 = 2;
export const LINK_QR_MAX_LENGTH = 1024;

export const LINK_KEY_BYTES = 32;
export const LINK_SESSION_ID_MIN_BYTES = 16;
export const LINK_SESSION_ID_MAX_BYTES = 32;
export const LINK_NONCE_BYTES = 24;
export const LINK_TAG_BYTES = 16;
/** A sealed Account Secret: 32 plaintext bytes plus the 16-byte Poly1305 tag. */
export const LINK_CIPHERTEXT_BYTES = LINK_KEY_BYTES + LINK_TAG_BYTES;
export const LINK_CODE_DIGITS = 6;
/** Twelve 11-bit words carry 132 bits of match-phrase entropy. */
export const LINK_MATCH_WORDS = 12;
/** Version 2 shows a five-word (55 bits) phrase: 4 words is 44 bits and is grindable. */
export const LINK_MATCH_WORDS_V3 = 5;
export const LINK_MATCH_BITS_PER_WORD = 11;
/** The QR-only pairing token has 128 bits of entropy. */
export const LINK_PAIR_TOKEN_BYTES = 16;

/** The join proof is an HMAC-SHA256 tag. */
export const LINK_JOIN_PROOF_BYTES = 32;
/** The key-confirmation tag is an HMAC-SHA256 over the derived key. */
export const LINK_KEY_CONFIRM_BYTES = 32;
/** The presenter's confirmation tag is an HMAC-SHA256 over the derived key. */
export const LINK_PRESENTER_CONFIRM_BYTES = 32;

/** A 20-bit draw ranges over 0..1,048,575; draws at or above 1,000,000 are rejected. */
const LINK_CODE_LIMIT = 1_000_000;
const LINK_CODE_DRAW_BYTES = 3;
const LINK_CODE_MAX_ATTEMPTS = 64;

const LINK_KEY_INFO = new TextEncoder().encode("link/v1");
const LINK_MATCH_DOMAIN = new TextEncoder().encode("link-match/v2");
const LINK_MATCH_DOMAIN_V3 = new TextEncoder().encode("link-match/v3");
const LINK_JOIN_DOMAIN = new TextEncoder().encode("link-join/v2");
const LINK_CONFIRM_DOMAIN = new TextEncoder().encode("link-confirm/v2");
const LINK_PRESENTER_CONFIRM_DOMAIN = new TextEncoder().encode("link-presenter-confirm/v2");
const UTF8 = new TextEncoder();
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export type RandomBytes = (length: number) => Uint8Array;

/** How the two devices exchanged the session: a scanned QR or a typed code. */
export type LinkMode = "qr" | "code";

export type LinkProtocolErrorCode =
  | "invalid-random"
  | "random-unavailable"
  | "code-generation-failed"
  | "invalid-code"
  | "invalid-session-id"
  | "invalid-public-key"
  | "invalid-secret-key"
  | "invalid-key"
  | "invalid-nonce"
  | "invalid-ciphertext"
  | "invalid-aad"
  | "invalid-account-secret"
  | "invalid-prepared-secret"
  | "invalid-token"
  | "invalid-mode"
  | "crypto-failed"
  | "encrypt-failed"
  | "decrypt-failed";

export class LinkProtocolError extends Error {
  readonly code: LinkProtocolErrorCode;

  constructor(code: LinkProtocolErrorCode, message: string) {
    super(message);
    this.name = "LinkProtocolError";
    this.code = code;
  }
}

/** The key material a joiner may hold before the user confirms the match phrase. */
export interface PreparedLinkSecret {
  readonly key: Uint8Array;
  /**
   * The match phrase this path asks the user to compare. v1 shows twelve words
   * on both devices. v2 shows five words on the typed path only; the QR path
   * shows no words and confirms through the mutual confirmation tags instead.
   */
  readonly matchCode: string;
  readonly aad: Uint8Array;
}

/**
 * Branded in memory so releaseLinkSecret cannot be called with a hand-built
 * object. Cloning or serializing the prepared value intentionally loses the
 * brand.
 */
const preparedLinkSecrets = new WeakSet<PreparedLinkSecret>();

function secureRandomBytes(length: number): Uint8Array {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi === undefined || typeof cryptoApi.getRandomValues !== "function") {
    throw new LinkProtocolError("random-unavailable", "Secure randomness is unavailable.");
  }
  const output = new Uint8Array(length);
  try {
    cryptoApi.getRandomValues(output);
  } catch {
    throw new LinkProtocolError("random-unavailable", "Secure randomness is unavailable.");
  }
  return output;
}

function readRandom(randomBytes: RandomBytes, length: number): Uint8Array {
  let value: Uint8Array;
  try {
    value = randomBytes(length);
  } catch {
    throw new LinkProtocolError("invalid-random", "The random source failed.");
  }
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new LinkProtocolError("invalid-random", "The random source returned the wrong length.");
  }
  return Uint8Array.from(value);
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

function isAllZero(bytes: Uint8Array): boolean {
  let accumulator = 0;
  for (const byte of bytes) accumulator |= byte;
  return accumulator === 0;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Strict, canonical unpadded base64url. Anything that does not re-encode to
 * the same text (padding, non-canonical trailing bits, foreign characters) is
 * rejected.
 */
function decodeBase64Url(value: string): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0 || !BASE64URL_RE.test(value)) return null;
  if (value.length % 4 === 1) return null;
  let binary: string;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return encodeBase64Url(bytes) === value ? bytes : null;
}

function isCanonicalSessionId(sessionId: string): boolean {
  if (typeof sessionId !== "string" || sessionId.length === 0) return false;
  const bytes = decodeBase64Url(sessionId);
  return (
    bytes !== null &&
    bytes.length >= LINK_SESSION_ID_MIN_BYTES &&
    bytes.length <= LINK_SESSION_ID_MAX_BYTES
  );
}

function assertSessionId(sessionId: string): void {
  if (!isCanonicalSessionId(sessionId)) {
    throw new LinkProtocolError("invalid-session-id", "Invalid link session id.");
  }
}

function assertPublicKey(publicKey: Uint8Array): void {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== LINK_KEY_BYTES) {
    throw new LinkProtocolError("invalid-public-key", "Invalid link public key.");
  }
}

function assertToken(token: Uint8Array): void {
  if (!(token instanceof Uint8Array) || token.length !== LINK_PAIR_TOKEN_BYTES) {
    throw new LinkProtocolError("invalid-token", "Invalid link token.");
  }
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

function assertSecretKey(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.length !== LINK_KEY_BYTES) {
    throw new LinkProtocolError("invalid-secret-key", "Invalid link secret key.");
  }
}

function assertAccountSecret(accountSecret: Uint8Array): void {
  if (!(accountSecret instanceof Uint8Array) || accountSecret.length !== LINK_KEY_BYTES) {
    throw new LinkProtocolError("invalid-account-secret", "Invalid account secret length.");
  }
}

function assertKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== LINK_KEY_BYTES) {
    throw new LinkProtocolError("invalid-key", "Invalid link key.");
  }
}

function assertNonce(nonce: Uint8Array): void {
  if (!(nonce instanceof Uint8Array) || nonce.length !== LINK_NONCE_BYTES) {
    throw new LinkProtocolError("invalid-nonce", "Invalid link nonce.");
  }
}

function assertCiphertext(ciphertext: Uint8Array): void {
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== LINK_CIPHERTEXT_BYTES) {
    throw new LinkProtocolError("invalid-ciphertext", "Invalid link ciphertext.");
  }
}

function assertAad(aad: Uint8Array): void {
  if (!(aad instanceof Uint8Array)) {
    throw new LinkProtocolError("invalid-aad", "Invalid link associated data.");
  }
}

/**
 * 4-byte big-endian length prefixes make the concatenation unambiguous even
 * when a variable-length field changes width.
 */
function frameParts(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + 4 + part.length, 0);
  const output = new Uint8Array(total);
  const view = new DataView(output.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.length, false);
    offset += 4;
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/**
 * 6 decimal digits from 20 random bits. A 20-bit draw ranges over 0..1,048,575
 * while a 6-digit code needs 0..999,999, so draws at or above 1,000,000 are
 * rejected and redrawn. That keeps every code uniformly likely.
 */
export function createLinkCode(randomBytes: RandomBytes = secureRandomBytes): string {
  for (let attempt = 0; attempt < LINK_CODE_MAX_ATTEMPTS; attempt += 1) {
    const bytes = readRandom(randomBytes, LINK_CODE_DRAW_BYTES);
    const draw = ((bytes[0]! << 16) | (bytes[1]! << 8) | bytes[2]!) & 0xfffff;
    if (draw < LINK_CODE_LIMIT) {
      return draw.toString().padStart(LINK_CODE_DIGITS, "0");
    }
  }
  throw new LinkProtocolError("code-generation-failed", "Could not generate a link code.");
}

/** The QR-only pairing token. It never leaves the two devices through the relay. */
export function createLinkToken(randomBytes: RandomBytes = secureRandomBytes): Uint8Array {
  return readRandom(randomBytes, LINK_PAIR_TOKEN_BYTES);
}

export function formatLinkCode(code: string): string {
  if (typeof code !== "string" || code.length !== LINK_CODE_DIGITS || !/^\d+$/.test(code)) {
    throw new LinkProtocolError("invalid-code", "Invalid link code.");
  }
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** The QR carries the new device's ephemeral key, never the joiner's. */
export function encodeLinkQr(sessionId: string, initiatorPub: Uint8Array): string {
  assertSessionId(sessionId);
  assertPublicKey(initiatorPub);
  return `${LINK_QR_SCHEME}?v=${LINK_QR_VERSION}&s=${sessionId}&k=${encodeBase64Url(initiatorPub)}`;
}

/**
 * Strict QR parser. The scheme and version must match exactly, `v`, `s`, and
 * `k` must each appear exactly once with no other parameters, the key must be
 * 32 bytes, and the session id must be 16..32 canonical base64url bytes.
 * Payloads over LINK_QR_MAX_LENGTH are rejected before parsing. Anything else
 * returns null; this function never throws.
 */
export function decodeLinkQr(
  payload: string
): { sessionId: string; initiatorPub: Uint8Array } | null {
  if (typeof payload !== "string" || payload.length > LINK_QR_MAX_LENGTH) return null;
  const prefix = `${LINK_QR_SCHEME}?`;
  if (!payload.startsWith(prefix)) return null;
  const query = payload.slice(prefix.length);
  if (query.length === 0 || query.includes("#")) return null;

  const fields = new Map<string, string>();
  for (const part of query.split("&")) {
    const separator = part.indexOf("=");
    if (separator <= 0 || separator === part.length - 1) return null;
    const name = part.slice(0, separator);
    const value = part.slice(separator + 1);
    if (name !== "v" && name !== "s" && name !== "k") return null;
    if (fields.has(name)) return null;
    // base64url is unpadded, so an embedded "=" is never valid here.
    if (value.includes("=")) return null;
    fields.set(name, value);
  }
  if (fields.size !== 3) return null;
  if (fields.get("v") !== String(LINK_QR_VERSION)) return null;

  const sessionId = fields.get("s");
  const encodedKey = fields.get("k");
  if (sessionId === undefined || encodedKey === undefined) return null;
  if (!isCanonicalSessionId(sessionId)) return null;
  const initiatorPub = decodeBase64Url(encodedKey);
  if (initiatorPub === null || initiatorPub.length !== LINK_KEY_BYTES) return null;

  return { sessionId, initiatorPub };
}

/**
 * v2 QR: the presenter's ephemeral key plus a 16-byte pairing token. The token
 * binds the HKDF info and the scanner's join proof, so a relay cannot swap the
 * presenter key or replay a session as a different mode.
 */
export function encodeLinkQrV2(
  sessionId: string,
  presenterPub: Uint8Array,
  token: Uint8Array
): string {
  assertSessionId(sessionId);
  assertPublicKey(presenterPub);
  assertToken(token);
  return (
    `${LINK_QR_SCHEME}?v=${LINK_QR_VERSION_V2}` +
    `&s=${sessionId}&k=${encodeBase64Url(presenterPub)}&t=${encodeBase64Url(token)}`
  );
}

/**
 * Strict v2 QR parser. `v`, `s`, `k`, and `t` must each appear exactly once
 * with no other parameters, the keys and token must be canonical base64url of
 * the exact length, and the version must be 2. Returns null on anything else;
 * never throws.
 */
export function decodeLinkQrV2(
  payload: string
): { sessionId: string; presenterPub: Uint8Array; token: Uint8Array } | null {
  if (typeof payload !== "string" || payload.length > LINK_QR_MAX_LENGTH) return null;
  const prefix = `${LINK_QR_SCHEME}?`;
  if (!payload.startsWith(prefix)) return null;
  const query = payload.slice(prefix.length);
  if (query.length === 0 || query.includes("#")) return null;

  const fields = new Map<string, string>();
  for (const part of query.split("&")) {
    const separator = part.indexOf("=");
    if (separator <= 0 || separator === part.length - 1) return null;
    const name = part.slice(0, separator);
    const value = part.slice(separator + 1);
    if (name !== "v" && name !== "s" && name !== "k" && name !== "t") return null;
    if (fields.has(name)) return null;
    if (value.includes("=")) return null;
    fields.set(name, value);
  }
  if (fields.size !== 4) return null;
  if (fields.get("v") !== String(LINK_QR_VERSION_V2)) return null;

  const sessionId = fields.get("s");
  const encodedKey = fields.get("k");
  const encodedToken = fields.get("t");
  if (sessionId === undefined || encodedKey === undefined || encodedToken === undefined) {
    return null;
  }
  if (!isCanonicalSessionId(sessionId)) return null;
  const presenterPub = decodeBase64Url(encodedKey);
  if (presenterPub === null || presenterPub.length !== LINK_KEY_BYTES) return null;
  const token = decodeBase64Url(encodedToken);
  if (token === null || token.length !== LINK_PAIR_TOKEN_BYTES) return null;

  return { sessionId, presenterPub, token };
}

/** True only for a payload the v1 parser accepts; used to show the update message. */
export function isLegacyLinkQr(payload: string): boolean {
  return decodeLinkQr(payload) !== null;
}

export function createLinkKeyPair(randomBytes: RandomBytes = secureRandomBytes): {
  secret: Uint8Array;
  public: Uint8Array;
} {
  const secret = readRandom(randomBytes, LINK_KEY_BYTES);
  let publicKey: Uint8Array;
  try {
    publicKey = x25519.getPublicKey(secret);
  } catch {
    throw new LinkProtocolError("crypto-failed", "Link key derivation failed.");
  }
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== LINK_KEY_BYTES) {
    throw new LinkProtocolError("crypto-failed", "Link key derivation failed.");
  }
  return { secret, public: publicKey };
}

/**
 * X25519(secret, peerPublic), then HKDF-SHA256 with the session id as the salt
 * and "link/v1" as the info. Both sides pass their own secret and the peer's
 * public key and reach the same 32-byte key.
 *
 * An all-zero shared secret from a low-order peer key is rejected explicitly
 * before HKDF, independent of the curve library's own validation.
 */
export function deriveLinkKey(input: {
  readonly secret: Uint8Array;
  readonly peerPublic: Uint8Array;
  readonly sessionId: string;
}): Uint8Array {
  assertSecretKey(input.secret);
  assertPublicKey(input.peerPublic);
  assertSessionId(input.sessionId);

  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(input.secret, input.peerPublic);
  } catch {
    throw new LinkProtocolError("invalid-public-key", "Invalid link public key.");
  }
  try {
    if (!(shared instanceof Uint8Array) || shared.length !== LINK_KEY_BYTES || isAllZero(shared)) {
      throw new LinkProtocolError("invalid-public-key", "Invalid link public key.");
    }
    let derived: Uint8Array;
    try {
      derived = hkdf(sha256, shared, UTF8.encode(input.sessionId), LINK_KEY_INFO, LINK_KEY_BYTES);
    } catch {
      throw new LinkProtocolError("crypto-failed", "Link key derivation failed.");
    }
    if (!(derived instanceof Uint8Array) || derived.length !== LINK_KEY_BYTES) {
      throw new LinkProtocolError("crypto-failed", "Link key derivation failed.");
    }
    return derived;
  } finally {
    shared.fill(0);
  }
}

/**
 * HKDF info for v2. The QR path binds the pairing token; the code path has no
 * token and refuses one so the two modes can never share a key.
 */
function linkKeyInfoV2(mode: LinkMode, token?: Uint8Array): Uint8Array {
  if (mode === "qr") {
    if (!(token instanceof Uint8Array) || token.length !== LINK_PAIR_TOKEN_BYTES) {
      throw new LinkProtocolError("invalid-token", "Invalid link token.");
    }
    return concatBytes(UTF8.encode("link/v2/qr/"), UTF8.encode(encodeBase64Url(token)));
  }
  if (mode !== "code") throw new LinkProtocolError("invalid-mode", "Invalid link mode.");
  if (token !== undefined) throw new LinkProtocolError("invalid-token", "Invalid link token.");
  return UTF8.encode("link/v2/code");
}

/**
 * v2 key derivation: the same X25519 + HKDF-SHA256 as v1, with the mode and
 * QR token in the info string. Both devices pass the same mode and token and
 * reach the same 32-byte key.
 */
export function deriveLinkKeyV2(input: {
  readonly secret: Uint8Array;
  readonly peerPublic: Uint8Array;
  readonly sessionId: string;
  readonly mode: LinkMode;
  readonly token?: Uint8Array;
}): Uint8Array {
  assertSecretKey(input.secret);
  assertPublicKey(input.peerPublic);
  assertSessionId(input.sessionId);
  const info = linkKeyInfoV2(input.mode, input.token);

  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(input.secret, input.peerPublic);
  } catch {
    throw new LinkProtocolError("invalid-public-key", "Invalid link public key.");
  }
  try {
    if (!(shared instanceof Uint8Array) || shared.length !== LINK_KEY_BYTES || isAllZero(shared)) {
      throw new LinkProtocolError("invalid-public-key", "Invalid link public key.");
    }
    let derived: Uint8Array;
    try {
      derived = hkdf(sha256, shared, UTF8.encode(input.sessionId), info, LINK_KEY_BYTES);
    } catch {
      throw new LinkProtocolError("crypto-failed", "Link key derivation failed.");
    }
    if (!(derived instanceof Uint8Array) || derived.length !== LINK_KEY_BYTES) {
      throw new LinkProtocolError("crypto-failed", "Link key derivation failed.");
    }
    return derived;
  } finally {
    shared.fill(0);
  }
}

function computeLinkJoinProof(
  token: Uint8Array,
  sessionId: string,
  scannerPub: Uint8Array
): Uint8Array {
  assertToken(token);
  assertSessionId(sessionId);
  assertPublicKey(scannerPub);
  try {
    return hmac(sha256, token, frameParts([LINK_JOIN_DOMAIN, UTF8.encode(sessionId), scannerPub]));
  } catch {
    throw new LinkProtocolError("crypto-failed", "Link join proof failed.");
  }
}

/**
 * The scanner proves it holds the QR token: HMAC-SHA256 over the v2 domain, the
 * session id, and its own ephemeral public key. The relay never sees the token,
 * so it cannot forge a join for a QR session.
 */
export function linkJoinProof(
  token: Uint8Array,
  sessionId: string,
  scannerPub: Uint8Array
): Uint8Array {
  return computeLinkJoinProof(token, sessionId, scannerPub);
}

/** Constant-time comparison of the join proof. Malformed input is false, not a throw. */
export function verifyLinkJoinProof(
  token: Uint8Array,
  sessionId: string,
  scannerPub: Uint8Array,
  proof: Uint8Array
): boolean {
  if (!(proof instanceof Uint8Array) || proof.length !== LINK_JOIN_PROOF_BYTES) return false;
  try {
    return constantTimeEqual(computeLinkJoinProof(token, sessionId, scannerPub), proof);
  } catch {
    return false;
  }
}

function computeLinkKeyConfirm(
  key: Uint8Array,
  sessionId: string,
  presenterPub: Uint8Array,
  scannerPub: Uint8Array
): Uint8Array {
  assertKey(key);
  assertSessionId(sessionId);
  assertPublicKey(presenterPub);
  assertPublicKey(scannerPub);
  try {
    return hmac(
      sha256,
      key,
      frameParts([LINK_CONFIRM_DOMAIN, UTF8.encode(sessionId), presenterPub, scannerPub])
    );
  } catch {
    throw new LinkProtocolError("crypto-failed", "Link key confirmation failed.");
  }
}

/**
 * Machine key-agreement check. Both devices derive the same link key and send
 * this tag. A matching tag catches a derivation or version mismatch and proves
 * message ordering, so neither side trusts the match phrase across a failed
 * exchange. It does not authenticate public keys against a relay that
 * substitutes its own key on the typed path: there the five-word phrase is the
 * only gate, and only the QR token blocks substitution. It carries no secret
 * material beyond a keyed MAC.
 */
export function linkKeyConfirm(
  key: Uint8Array,
  sessionId: string,
  presenterPub: Uint8Array,
  scannerPub: Uint8Array
): Uint8Array {
  return computeLinkKeyConfirm(key, sessionId, presenterPub, scannerPub);
}

/** Constant-time comparison of the key-confirmation tag. Malformed input is false. */
export function verifyLinkKeyConfirm(
  key: Uint8Array,
  sessionId: string,
  presenterPub: Uint8Array,
  scannerPub: Uint8Array,
  confirm: Uint8Array
): boolean {
  if (!(confirm instanceof Uint8Array) || confirm.length !== LINK_KEY_CONFIRM_BYTES) return false;
  try {
    return constantTimeEqual(
      computeLinkKeyConfirm(key, sessionId, presenterPub, scannerPub),
      confirm
    );
  } catch {
    return false;
  }
}

function computeLinkPresenterConfirm(
  key: Uint8Array,
  sessionId: string,
  presenterPub: Uint8Array,
  scannerPub: Uint8Array
): Uint8Array {
  assertKey(key);
  assertSessionId(sessionId);
  assertPublicKey(presenterPub);
  assertPublicKey(scannerPub);
  try {
    return hmac(
      sha256,
      key,
      frameParts([LINK_PRESENTER_CONFIRM_DOMAIN, UTF8.encode(sessionId), presenterPub, scannerPub])
    );
  } catch {
    throw new LinkProtocolError("crypto-failed", "Link presenter confirmation failed.");
  }
}

/**
 * The presenter's half of the mutual check. It proves that the holder of the
 * derived key answered, which fixes ordering: on a guest-presents session the
 * host scanner can refuse to seal before that answer arrives. It never proves
 * that the real presenter is authentic on the typed path. Only the QR token
 * authenticates the presenter. The value is domain-separated from
 * `linkKeyConfirm`, so one direction can never be replayed as the other.
 */
export function linkPresenterConfirm(
  key: Uint8Array,
  sessionId: string,
  presenterPub: Uint8Array,
  scannerPub: Uint8Array
): Uint8Array {
  return computeLinkPresenterConfirm(key, sessionId, presenterPub, scannerPub);
}

/** Constant-time comparison of the presenter confirmation. Malformed input is false. */
export function verifyLinkPresenterConfirm(
  key: Uint8Array,
  sessionId: string,
  presenterPub: Uint8Array,
  scannerPub: Uint8Array,
  confirm: Uint8Array
): boolean {
  if (!(confirm instanceof Uint8Array) || confirm.length !== LINK_PRESENTER_CONFIRM_BYTES) {
    return false;
  }
  try {
    return constantTimeEqual(
      computeLinkPresenterConfirm(key, sessionId, presenterPub, scannerPub),
      confirm
    );
  } catch {
    return false;
  }
}

/**
 * AEAD associated data: frame(sessionId utf8, initiatorPub, joinerPub). The
 * length prefixes keep different field splits from producing the same bytes.
 */
export function linkAad(
  sessionId: string,
  initiatorPub: Uint8Array,
  joinerPub: Uint8Array
): Uint8Array {
  assertSessionId(sessionId);
  assertPublicKey(initiatorPub);
  assertPublicKey(joinerPub);
  return frameParts([UTF8.encode(sessionId), initiatorPub, joinerPub]);
}

/**
 * Joiner step 2: derive the key, AAD, and mandatory match phrase from the
 * initiator's public key. This deliberately does not seal or return
 * ciphertext.
 *
 * The Account Secret is validated here so a joiner that has none fails before
 * any match phrase is shown. It is never retained, sealed, or returned by this
 * function; releaseLinkSecret is the only seal path.
 *
 * CONTRACT: display `matchCode` on the joiner screen, require the user to
 * compare it with the initiator screen, and obtain an explicit confirmation.
 * Only then pass this exact object to releaseLinkSecret. Do not reconstruct or
 * serialize the object: releaseLinkSecret rejects anything this function did
 * not create.
 */
export function prepareLinkSecret(input: {
  readonly joinerSecret: Uint8Array;
  readonly initiatorPub: Uint8Array;
  readonly joinerPub: Uint8Array;
  readonly sessionId: string;
  readonly accountSecret: Uint8Array;
}): PreparedLinkSecret {
  assertSecretKey(input.joinerSecret);
  assertPublicKey(input.initiatorPub);
  assertPublicKey(input.joinerPub);
  assertSessionId(input.sessionId);
  assertAccountSecret(input.accountSecret);

  const key = deriveLinkKey({
    secret: input.joinerSecret,
    peerPublic: input.initiatorPub,
    sessionId: input.sessionId
  });
  try {
    const prepared: PreparedLinkSecret = Object.freeze({
      key,
      matchCode: linkMatchPhrase(input.sessionId, input.initiatorPub, input.joinerPub),
      aad: linkAad(input.sessionId, input.initiatorPub, input.joinerPub)
    });
    preparedLinkSecrets.add(prepared);
    return prepared;
  } catch (error) {
    key.fill(0);
    throw error;
  }
}

/**
 * v2 prepare: the same branded PreparedLinkSecret as v1, but keyed by the mode
 * and QR token and bound to the presenter-first phrase and AAD. `localSecret`
 * is this device's ephemeral secret and `peerPublic` is the other device's
 * public; `presenterPub`/`scannerPub` are the order both sides display and
 * authenticate, which depends on which device showed the QR or code.
 */
export function prepareLinkSecretV2(input: {
  readonly localSecret: Uint8Array;
  readonly peerPublic: Uint8Array;
  readonly presenterPub: Uint8Array;
  readonly scannerPub: Uint8Array;
  readonly sessionId: string;
  readonly accountSecret: Uint8Array;
  readonly mode: LinkMode;
  readonly token?: Uint8Array;
}): PreparedLinkSecret {
  assertSecretKey(input.localSecret);
  assertPublicKey(input.peerPublic);
  assertPublicKey(input.presenterPub);
  assertPublicKey(input.scannerPub);
  assertSessionId(input.sessionId);
  assertAccountSecret(input.accountSecret);

  const key = deriveLinkKeyV2({
    secret: input.localSecret,
    peerPublic: input.peerPublic,
    sessionId: input.sessionId,
    mode: input.mode,
    ...(input.token === undefined ? {} : { token: input.token })
  });
  try {
    const prepared: PreparedLinkSecret = Object.freeze({
      key,
      matchCode: linkMatchPhraseV3(input.presenterPub, input.scannerPub, input.sessionId),
      aad: linkAad(input.sessionId, input.presenterPub, input.scannerPub)
    });
    preparedLinkSecrets.add(prepared);
    return prepared;
  } catch (error) {
    key.fill(0);
    throw error;
  }
}

/**
 * Joiner step 4: seal the Account Secret with the prepared key. Call this only
 * after the user has confirmed the match. v1 requires the twelve-word
 * comparison on both screens. v2 typed requires five words; v2 QR requires the
 * mutual confirmation MACs instead of any words.
 */
export function releaseLinkSecret(
  prepared: PreparedLinkSecret,
  accountSecret: Uint8Array
): { nonce: Uint8Array; ciphertext: Uint8Array } {
  if (typeof prepared !== "object" || prepared === null || !preparedLinkSecrets.has(prepared)) {
    throw new LinkProtocolError("invalid-prepared-secret", "Invalid prepared link secret.");
  }
  assertAccountSecret(accountSecret);
  return sealAccountSecret(prepared.key, accountSecret, prepared.aad);
}

/** Internal: only releaseLinkSecret may seal; there is no standalone seal API. */
function sealAccountSecret(
  key: Uint8Array,
  accountSecret: Uint8Array,
  aad: Uint8Array
): { nonce: Uint8Array; ciphertext: Uint8Array } {
  assertKey(key);
  assertAccountSecret(accountSecret);
  assertAad(aad);

  const nonce = secureRandomBytes(LINK_NONCE_BYTES);
  let ciphertext: Uint8Array;
  try {
    ciphertext = xchacha20poly1305(key, nonce, aad).encrypt(accountSecret);
  } catch {
    throw new LinkProtocolError("encrypt-failed", "The link secret could not be sealed.");
  }
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== LINK_CIPHERTEXT_BYTES) {
    throw new LinkProtocolError("encrypt-failed", "The link secret could not be sealed.");
  }
  return { nonce, ciphertext };
}

/** Opens the sealed Account Secret. Every failure is a LinkProtocolError. */
export function openAccountSecret(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array
): Uint8Array {
  assertKey(key);
  assertNonce(nonce);
  assertCiphertext(ciphertext);
  assertAad(aad);

  let accountSecret: Uint8Array;
  try {
    accountSecret = xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } catch {
    throw new LinkProtocolError("decrypt-failed", "The link secret could not be opened.");
  }
  if (accountSecret.length !== LINK_KEY_BYTES) {
    accountSecret.fill(0);
    throw new LinkProtocolError("invalid-account-secret", "Invalid account secret length.");
  }
  return accountSecret;
}

/**
 * v1 match phrase: twelve words, shown on both devices on both paths. It binds
 * the session id and both public keys. Twelve BIP39 words carry 132 bits, so a
 * malicious relay cannot find a colliding key pair inside the 120-second
 * session; a six-digit checksum would be only 20 bits and is deliberately not
 * used.
 *
 * v2 does not use this function. It derives its phrase with
 * `linkMatchPhraseV3`: five words on the typed path only, and no words at all
 * on the QR path, where the mutual confirmation tags replace the comparison.
 */
export function linkMatchPhrase(
  sessionId: string,
  initiatorPub: Uint8Array,
  joinerPub: Uint8Array
): string {
  let digest: Uint8Array;
  try {
    digest = sha256(concatBytes(LINK_MATCH_DOMAIN, linkAad(sessionId, initiatorPub, joinerPub)));
  } catch (error) {
    if (error instanceof LinkProtocolError) throw error;
    throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
  }
  if (!(digest instanceof Uint8Array) || digest.length < 17) {
    throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
  }
  if (LINK_MATCH_WORDLIST.length !== 2048) {
    throw new LinkProtocolError("crypto-failed", "Link match word list is unavailable.");
  }
  const words: string[] = [];
  for (let index = 0; index < LINK_MATCH_WORDS; index += 1) {
    const bitOffset = index * LINK_MATCH_BITS_PER_WORD;
    let wordIndex = 0;
    for (let bit = 0; bit < LINK_MATCH_BITS_PER_WORD; bit += 1) {
      const absolute = bitOffset + bit;
      const byte = digest[absolute >>> 3];
      if (byte === undefined) {
        throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
      }
      wordIndex = (wordIndex << 1) | ((byte >>> (7 - (absolute & 7))) & 1);
    }
    const word = LINK_MATCH_WORDLIST[wordIndex];
    if (word === undefined) {
      throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
    }
    words.push(word);
  }
  return words.join(" ");
}

function phraseFromDigest(digest: Uint8Array, wordCount: number): string {
  if (!(digest instanceof Uint8Array) || digest.length < 17) {
    throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
  }
  if (LINK_MATCH_WORDLIST.length !== 2048) {
    throw new LinkProtocolError("crypto-failed", "Link match word list is unavailable.");
  }
  const words: string[] = [];
  for (let index = 0; index < wordCount; index += 1) {
    const bitOffset = index * LINK_MATCH_BITS_PER_WORD;
    let wordIndex = 0;
    for (let bit = 0; bit < LINK_MATCH_BITS_PER_WORD; bit += 1) {
      const absolute = bitOffset + bit;
      const byte = digest[absolute >>> 3];
      if (byte === undefined) {
        throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
      }
      wordIndex = (wordIndex << 1) | ((byte >>> (7 - (absolute & 7))) & 1);
    }
    const word = LINK_MATCH_WORDLIST[wordIndex];
    if (word === undefined) {
      throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
    }
    words.push(word);
  }
  return words.join(" ");
}

/**
 * v2 match phrase: five words (55 bits) over a v3 domain. It binds the session
 * id and both public keys in presenter-then-scanner order. Five words keep the
 * manual comparison to one short line while leaving a relay far less room to
 * grind a collision inside the 120-second session than four words would.
 */
export function linkMatchPhraseV3(
  presenterPub: Uint8Array,
  scannerPub: Uint8Array,
  sessionId: string
): string {
  let digest: Uint8Array;
  try {
    digest = sha256(
      concatBytes(LINK_MATCH_DOMAIN_V3, linkAad(sessionId, presenterPub, scannerPub))
    );
  } catch (error) {
    if (error instanceof LinkProtocolError) throw error;
    throw new LinkProtocolError("crypto-failed", "Link match phrase derivation failed.");
  }
  return phraseFromDigest(digest, LINK_MATCH_WORDS_V3);
}
