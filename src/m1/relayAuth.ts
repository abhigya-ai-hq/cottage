/**
 * Relay identity derived from the Account Secret.
 *
 * The Account Secret never leaves the device. It derives the Evolu owner and a
 * separate Ed25519 relay auth key for the registration proof. The recovery key
 * is not involved here: rotating it does not rotate the relay identity. The
 * domains and framing below mirror the relay's `pass.ts` exactly; golden
 * fixtures generated from that module keep them from drifting.
 */

import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import type { AppOwner } from "@evolu/common";
import { RELAY_AUTH_INFO, assertAccountSecret, deriveRelayAuthKey } from "./accountSecret";

export { RELAY_AUTH_INFO };
export const OWNER_AUTH_DOMAIN = new TextEncoder().encode("owner-auth/v1");
export const WRITE_KEY_DOMAIN = new TextEncoder().encode("write-key/v1");
export const TRANSCRIPT_DOMAIN = new TextEncoder().encode("relay-register/v1");
export const PASS_DOMAIN = new TextEncoder().encode("admission-pass/v1");

const HASH_BYTES = 32;
const OWNER_AUTH_PUB_BYTES = 32;
const CHALLENGE_BYTES = 32;
const SIGNATURE_BYTES = 64;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export class RelayAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayAuthError";
  }
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(
  value: string,
  expectedBytes?: number,
  label = "value"
): Uint8Array {
  if (typeof value !== "string" || value.length === 0 || !BASE64URL_RE.test(value)) {
    throw new RelayAuthError(`invalid ${label}`);
  }
  let binary: string;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    throw new RelayAuthError(`invalid ${label}`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) {
    throw new RelayAuthError(`invalid ${label}`);
  }
  return bytes;
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/** SHA-256 of the concatenated parts. */
export function sha256Bytes(...parts: readonly Uint8Array[]): Uint8Array {
  return sha256(concatBytes(...parts));
}

/** HKDF-SHA256(accountSecret, zero salt, "relay-auth/v1", 32) as the Ed25519 seed. */
export function relayAuthKey(accountSecret: Uint8Array): Uint8Array {
  try {
    return deriveRelayAuthKey(accountSecret);
  } catch {
    throw new RelayAuthError("invalid account secret");
  }
}

/** SHA-256("owner-auth/v1" ‖ ownerAuthPub). */
export function ownerAuthKeyHash(ownerAuthPub: Uint8Array): Uint8Array {
  if (ownerAuthPub.length !== OWNER_AUTH_PUB_BYTES) {
    throw new RelayAuthError("invalid owner auth public key");
  }
  return sha256Bytes(OWNER_AUTH_DOMAIN, ownerAuthPub);
}

/** SHA-256("write-key/v1" ‖ writeKey). */
export function writeKeyHash(writeKey: Uint8Array): Uint8Array {
  if (writeKey.length !== 16) throw new RelayAuthError("invalid write key");
  return sha256Bytes(WRITE_KEY_DOMAIN, writeKey);
}

/** Ed25519 signature over the relay's framed registration transcript. */
export function signOwnerProof(accountSecret: Uint8Array, transcript: Uint8Array): Uint8Array {
  const signature = ed25519.sign(transcript, relayAuthKey(accountSecret));
  if (signature.length !== SIGNATURE_BYTES) throw new RelayAuthError("invalid signature");
  return signature;
}

/** The relay's pass signature payload: "admission-pass/v1" || 0x00 || pass. */
export function admissionPassSignaturePayload(passBytes: Uint8Array): Uint8Array {
  return concatBytes(PASS_DOMAIN, Uint8Array.of(0), passBytes);
}

export interface TranscriptInput {
  readonly origin: string;
  readonly ownerId: string;
  readonly passHash: Uint8Array;
  readonly ownerAuthPub: Uint8Array;
  readonly writeKeyHash: Uint8Array;
  readonly challenge: Uint8Array;
}

function frame(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + 4 + part.length, 0);
  const output = new Uint8Array(total);
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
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
 * The exact relay transcript:
 * frame("relay-register/v1", origin, ownerId, SHA-256(passBytes),
 * ownerAuthPub, writeKeyHash, challenge).
 */
export function createTranscript(input: TranscriptInput): Uint8Array {
  if (input.origin.length === 0 || input.origin.length > 512) {
    throw new RelayAuthError("invalid origin");
  }
  if (input.ownerId.length === 0 || input.ownerId.length > 256) {
    throw new RelayAuthError("invalid owner id");
  }
  if (input.passHash.length !== HASH_BYTES) throw new RelayAuthError("invalid pass hash");
  if (input.ownerAuthPub.length !== OWNER_AUTH_PUB_BYTES) {
    throw new RelayAuthError("invalid owner auth public key");
  }
  if (input.writeKeyHash.length !== HASH_BYTES) throw new RelayAuthError("invalid write key hash");
  if (input.challenge.length !== CHALLENGE_BYTES) {
    throw new RelayAuthError("invalid challenge");
  }

  return frame([
    TRANSCRIPT_DOMAIN,
    new TextEncoder().encode(input.origin),
    new TextEncoder().encode(input.ownerId),
    input.passHash,
    input.ownerAuthPub,
    input.writeKeyHash,
    input.challenge
  ]);
}

export interface RelayIdentity {
  readonly ownerId: string;
  readonly writeKey: Uint8Array;
  readonly ownerAuthPub: Uint8Array;
  readonly ownerAuthKeyHash: Uint8Array;
  readonly writeKeyHash: Uint8Array;
  signOwnerProof(transcript: Uint8Array): Uint8Array;
  /** Signs the control-plane relay-pass challenge message. */
  signRelayPass(message: Uint8Array): Uint8Array;
}

/** Derives the relay identity from the Account Secret and its Evolu owner. */
export function identityFrom(appOwner: AppOwner, accountSecret: Uint8Array): RelayIdentity {
  const seed = relayAuthKey(assertAccountSecret(accountSecret));
  const ownerAuthPub = ed25519.getPublicKey(seed);
  if (ownerAuthPub.length !== OWNER_AUTH_PUB_BYTES) {
    throw new RelayAuthError("invalid derived owner auth public key");
  }
  return {
    ownerId: appOwner.id,
    writeKey: appOwner.writeKey,
    ownerAuthPub,
    ownerAuthKeyHash: ownerAuthKeyHash(ownerAuthPub),
    writeKeyHash: writeKeyHash(appOwner.writeKey),
    signOwnerProof: (transcript) => ed25519.sign(transcript, seed),
    signRelayPass: (message) => ed25519.sign(message, seed)
  };
}
