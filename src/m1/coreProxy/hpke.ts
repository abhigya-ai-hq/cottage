/**
 * HPKE RFC 9180 mode Base with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, and
 * AES-256-GCM, plus the Cottage session key schedule.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { extract, hkdf, expand } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, equalBytes, utf8 } from "./bytes";

export const HPKE_INFO = utf8("confide/core/v1");
export const EXPORT_LABEL = utf8("confide/core/v1");
export const C2S_INFO = utf8("confide/core/v1/c2s");
export const S2C_INFO = utf8("confide/core/v1/s2c");

const KEM_ID = new Uint8Array([0x00, 0x20]);
const KDF_ID = new Uint8Array([0x00, 0x01]);
const AEAD_ID = new Uint8Array([0x00, 0x02]);
const KEM_SUITE_ID = concatBytes(utf8("KEM"), KEM_ID);
const HPKE_SUITE_ID = concatBytes(utf8("HPKE"), KEM_ID, KDF_ID, AEAD_ID);
const HPKE_VERSION = utf8("HPKE-v1");
const N_SECRET = 32;
const N_K = 32;
const N_N = 12;

function i2osp(value: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  if (length === 2) view.setUint16(0, value, false);
  else view.setUint8(0, value);
  return out;
}

function labeledExtract(
  suiteId: Uint8Array,
  salt: Uint8Array,
  label: string,
  ikm: Uint8Array
): Uint8Array {
  // RFC 9180 LabeledExtract: Extract(salt, "HPKE-v1" || suite_id || label || ikm).
  // @noble/hashes takes HMAC input as the second argument and the key as the third.
  return extract(sha256, concatBytes(HPKE_VERSION, suiteId, utf8(label), ikm), salt);
}

function labeledExpand(
  suiteId: Uint8Array,
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number
): Uint8Array {
  return expand(
    sha256,
    prk,
    concatBytes(i2osp(length, 2), HPKE_VERSION, suiteId, utf8(label), info),
    length
  );
}

function dh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  const shared = x25519.getSharedSecret(secretKey, publicKey);
  if (shared.byteLength !== 32 || shared.every((byte) => byte === 0)) {
    throw new Error("invalid X25519 shared secret");
  }
  return shared;
}

/** DHKEM(X25519) ExtractAndExpand: returns the shared secret. */
export function kemExtractAndExpand(dhValue: Uint8Array, kemContext: Uint8Array): Uint8Array {
  const eaePrk = labeledExtract(KEM_SUITE_ID, new Uint8Array(0), "eae_prk", dhValue);
  return labeledExpand(KEM_SUITE_ID, eaePrk, "shared_secret", kemContext, N_SECRET);
}

/** Deterministic sender setup for fixed-vector tests. */
export function setupBaseSDeterministic(
  recipientPublicKey: Uint8Array,
  ephemeralSecretKey: Uint8Array,
  info: Uint8Array = HPKE_INFO
): {
  readonly enc: Uint8Array;
  readonly sharedSecret: Uint8Array;
  readonly exporterSecret: Uint8Array;
} {
  if (recipientPublicKey.byteLength !== 32)
    throw new Error("recipient public key must be 32 bytes");
  if (ephemeralSecretKey.byteLength !== 32)
    throw new Error("ephemeral secret key must be 32 bytes");
  const enc = x25519.getPublicKey(ephemeralSecretKey);
  const dhValue = dh(ephemeralSecretKey, recipientPublicKey);
  const kemContext = concatBytes(enc, recipientPublicKey);
  const sharedSecret = kemExtractAndExpand(dhValue, kemContext);
  const pskIdHash = labeledExtract(
    HPKE_SUITE_ID,
    new Uint8Array(0),
    "psk_id_hash",
    new Uint8Array(0)
  );
  const infoHash = labeledExtract(HPKE_SUITE_ID, new Uint8Array(0), "info_hash", info);
  const keyScheduleContext = concatBytes(new Uint8Array([0x00]), pskIdHash, infoHash);
  const secret = labeledExtract(HPKE_SUITE_ID, sharedSecret, "secret", new Uint8Array(0));
  const key = labeledExpand(HPKE_SUITE_ID, secret, "key", keyScheduleContext, N_K);
  const baseNonce = labeledExpand(HPKE_SUITE_ID, secret, "base_nonce", keyScheduleContext, N_N);
  const exporterSecret = labeledExpand(HPKE_SUITE_ID, secret, "exp", keyScheduleContext, N_SECRET);
  // Mode Base has no exporter to use for AEAD here; keys are derived directly.
  void key;
  void baseNonce;
  return { enc, sharedSecret, exporterSecret };
}

/** Deterministic receiver setup for tests; mirrors SetupBaseR. */
export function setupBaseRDeterministic(
  recipientSecretKey: Uint8Array,
  enc: Uint8Array,
  info: Uint8Array = HPKE_INFO
): { readonly sharedSecret: Uint8Array; readonly exporterSecret: Uint8Array } {
  if (recipientSecretKey.byteLength !== 32)
    throw new Error("recipient secret key must be 32 bytes");
  if (enc.byteLength !== 32) throw new Error("enc must be 32 bytes");
  const recipientPublicKey = x25519.getPublicKey(recipientSecretKey);
  const dhValue = dh(recipientSecretKey, enc);
  const kemContext = concatBytes(enc, recipientPublicKey);
  const sharedSecret = kemExtractAndExpand(dhValue, kemContext);
  const pskIdHash = labeledExtract(
    HPKE_SUITE_ID,
    new Uint8Array(0),
    "psk_id_hash",
    new Uint8Array(0)
  );
  const infoHash = labeledExtract(HPKE_SUITE_ID, new Uint8Array(0), "info_hash", info);
  const keyScheduleContext = concatBytes(new Uint8Array([0x00]), pskIdHash, infoHash);
  const secret = labeledExtract(HPKE_SUITE_ID, sharedSecret, "secret", new Uint8Array(0));
  const exporterSecret = labeledExpand(HPKE_SUITE_ID, secret, "exp", keyScheduleContext, N_SECRET);
  return { sharedSecret, exporterSecret };
}

export function hpkeExport(
  exporterSecret: Uint8Array,
  label: Uint8Array,
  length: number
): Uint8Array {
  return labeledExpand(HPKE_SUITE_ID, exporterSecret, "sec", label, length);
}

/** Random ephemeral setup used by the client. */
export function setupBaseS(
  recipientPublicKey: Uint8Array,
  info: Uint8Array = HPKE_INFO
): {
  readonly enc: Uint8Array;
  readonly sharedSecret: Uint8Array;
  readonly exporterSecret: Uint8Array;
} {
  const ephemeralSecretKey = x25519.utils.randomSecretKey();
  return setupBaseSDeterministic(recipientPublicKey, ephemeralSecretKey, info);
}

/** Derives the directional keys from the exported session secret and raw session id. */
export function deriveSessionKeys(
  sessionSecret: Uint8Array,
  sessionId: Uint8Array
): { readonly c2sKey: Uint8Array; readonly s2cKey: Uint8Array } {
  return {
    c2sKey: hkdf(sha256, sessionSecret, sessionId, C2S_INFO, 32),
    s2cKey: hkdf(sha256, sessionSecret, sessionId, S2C_INFO, 32)
  };
}

export function requestNonce(): Uint8Array {
  return new Uint8Array(12);
}

export function requestAad(sessionId: Uint8Array): Uint8Array {
  return concatBytes(sessionId, utf8("req"));
}

export function responseAad(sessionId: Uint8Array, sequence: number | bigint): Uint8Array {
  const seq = new Uint8Array(8);
  new DataView(seq.buffer).setBigUint64(0, BigInt(sequence), false);
  return concatBytes(sessionId, utf8("res"), seq);
}

export function sealRequest(
  c2sKey: Uint8Array,
  sessionId: Uint8Array,
  plaintext: Uint8Array
): Uint8Array {
  return gcm(c2sKey, requestNonce(), requestAad(sessionId)).encrypt(plaintext);
}

export function openResponseFrame(
  s2cKey: Uint8Array,
  sessionId: Uint8Array,
  sequence: number | bigint,
  nonce: Uint8Array,
  ciphertext: Uint8Array
): Uint8Array {
  if (nonce.byteLength !== 12) throw new Error("frame nonce must be 12 bytes");
  if (ciphertext.byteLength < 16) throw new Error("frame ciphertext is shorter than a tag");
  return gcm(s2cKey, nonce, responseAad(sessionId, sequence)).decrypt(ciphertext);
}

export function sessionSecretFromExporter(exporterSecret: Uint8Array): Uint8Array {
  return hpkeExport(exporterSecret, EXPORT_LABEL, 32);
}

export { equalBytes };
