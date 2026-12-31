/**
 * AWS Nitro COSE Sign1 attestation verification and build-time PCR manifest.
 * Runs in the browser with WebCrypto and the pinned AWS Nitro root.
 */
import { X509Certificate, X509ChainBuilder } from "@peculiar/x509";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import * as cbor from "cbor2";
import { AttestationError } from "./errors";
import {
  base64Decode,
  base64DecodeFixed,
  bytesToArrayBuffer,
  equalBytes,
  hexDecode,
  hexEncode,
  utf8
} from "./bytes";
import { parseStrictJson } from "./strictJson";
import {
  PINNED_NITRO_MANIFEST_RAW,
  PINNED_NITRO_MANIFEST_SIGNATURE_RAW,
  PINNED_NITRO_RELEASE_PUBLIC_KEY_HEX
} from "./pinnedManifest.generated";

/** Pinned AWS Nitro Enclaves root certificate (DER, 533 bytes). */
const AWS_NITRO_ROOT_DER_B64 =
  "MIICETCCAZagAwIBAgIRAPkxdWgbkK/hHUbMtOTn+FYwCgYIKoZIzj0EAwMwSTELMAkGA1UEBhMCVVMxDzANBgNVBAoMBkFtYXpvbjEMMAoGA1UECwwDQVdTMRswGQYDVQQDDBJhd3Mubml0cm8tZW5jbGF2ZXMwHhcNMTkxMDI4MTMyODA1WhcNNDkxMDI4MTQyODA1WjBJMQswCQYDVQQGEwJVUzEPMA0GA1UECgwGQW1hem9uMQwwCgYDVQQLDANBV1MxGzAZBgNVBAMMEmF3cy5uaXRyby1lbmNsYXZlczB2MBAGByqGSM49AgEGBSuBBAAiA2IABPwCVOumCMHzaHDimtqQvkY4MpJzbolL//Zy2YlES1BR5TSksfbb48C8WBoyt7F2Bw7eEtaaP+ohG2bnUs990d0JX28TcPQXCEPZ3BABIeTPYwEoCWZEh8l5YoQwTcU/9KNCMEAwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUkCW1DdkFR+eWw5b6cp3PmanfS5YwDgYDVR0PAQH/BAQDAgGGMAoGCCqGSM49BAMDA2kAMGYCMQCjfy+Rocm9Xue4YnwWmNJVA44fA0P5W2OpYow9OYCVRaEevL8uO1XYru5xtMPWrfMCMQCi85sWBbJwKKXdS6BptQFuZbT73o/gBh1qUxl/nNr12UO8Yfwr6wPLb+6NIwLz3/Y=";

export const AWS_NITRO_ROOT_DER: Uint8Array = base64Decode(AWS_NITRO_ROOT_DER_B64)!;

export type NitroPolicy = {
  readonly version: 1;
  readonly measurement: string;
  readonly source_revision: string;
  readonly image_sha256: string;
  /**
   * OCI registry digest of the measured core proxy image (`sha256:<64hex>`).
   * Binds only the core image. The client validates the format only and cannot
   * identify which image the digest belongs to.
   */
  readonly oci_image_digest: string;
  readonly source_tag: string;
  readonly build_recipe_sha256: string;
  readonly lockfile_hashes: Readonly<Record<string, string>>;
  readonly pcrs: { readonly 0: string; readonly 1: string; readonly 2: string };
};

export type NitroManifestJSON = {
  readonly version?: unknown;
  readonly measurement?: unknown;
  readonly placeholder?: unknown;
  readonly source_revision?: unknown;
  readonly image_sha256?: unknown;
  readonly oci_image_digest?: unknown;
  readonly source_tag?: unknown;
  readonly build_recipe_sha256?: unknown;
  readonly lockfile_hashes?: unknown;
  readonly pcrs?: unknown;
};

export type NitroPinnedArtifacts = {
  readonly manifestRaw: string;
  readonly signatureRaw: string;
  readonly publicKeyHex: string;
};

/** Build-time embedded pin. Tracked values are placeholders and fail closed. */
export const PINNED_NITRO_PIN: NitroPinnedArtifacts = Object.freeze({
  manifestRaw: PINNED_NITRO_MANIFEST_RAW,
  signatureRaw: PINNED_NITRO_MANIFEST_SIGNATURE_RAW,
  publicKeyHex: PINNED_NITRO_RELEASE_PUBLIC_KEY_HEX
});

const MANIFEST_FIELDS = new Set([
  "version",
  "measurement",
  "placeholder",
  "source_revision",
  "image_sha256",
  "oci_image_digest",
  "source_tag",
  "build_recipe_sha256",
  "lockfile_hashes",
  "pcrs"
]);

const SIGNATURE_FIELDS = new Set([
  "version",
  "algorithm",
  "key_id",
  "manifest_sha256",
  "signature"
]);

const LOCKFILE_PATH = /^[A-Za-z0-9_+-][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9_+-][A-Za-z0-9._+-]*)*$/;

/**
 * Validates a manifest against the core measurement schema. A placeholder,
 * missing flag, unknown field, missing required PCR, wrong digest length, or
 * unexpected PCR key fails closed.
 */
export function parseNitroManifest(json: unknown): NitroPolicy {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new AttestationError("nitro manifest is not an object", "policy");
  }
  const manifest = json as NitroManifestJSON;
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_FIELDS.has(key)) {
      throw new AttestationError("nitro manifest has an unexpected field", "policy");
    }
  }
  if (manifest.version !== 1) {
    throw new AttestationError("nitro manifest version is unsupported", "policy");
  }
  if (typeof manifest.placeholder !== "boolean") {
    throw new AttestationError("nitro manifest has an invalid placeholder flag", "policy");
  }
  if (manifest.placeholder) {
    throw new AttestationError("nitro manifest is a placeholder", "policy");
  }
  if (
    typeof manifest.measurement !== "string" ||
    manifest.measurement.length < 1 ||
    manifest.measurement.length > 128 ||
    manifest.measurement.trim() === ""
  ) {
    throw new AttestationError("nitro manifest has no valid measurement id", "policy");
  }
  if (
    typeof manifest.source_revision !== "string" ||
    !/^[0-9a-f]{7,64}$/.test(manifest.source_revision)
  ) {
    throw new AttestationError("nitro manifest source_revision is invalid", "policy");
  }
  if (typeof manifest.image_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.image_sha256)) {
    throw new AttestationError("nitro manifest image_sha256 is invalid", "policy");
  }
  if (
    typeof manifest.oci_image_digest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(manifest.oci_image_digest)
  ) {
    throw new AttestationError("nitro manifest oci_image_digest is invalid", "policy");
  }
  if (
    typeof manifest.source_tag !== "string" ||
    !/^core-proxy-v[0-9][0-9A-Za-z.+-]*$/.test(manifest.source_tag)
  ) {
    throw new AttestationError("nitro manifest source_tag is invalid", "policy");
  }
  if (
    typeof manifest.build_recipe_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(manifest.build_recipe_sha256)
  ) {
    throw new AttestationError("nitro manifest build_recipe_sha256 is invalid", "policy");
  }
  if (
    manifest.lockfile_hashes === null ||
    typeof manifest.lockfile_hashes !== "object" ||
    Array.isArray(manifest.lockfile_hashes)
  ) {
    throw new AttestationError("nitro manifest lockfile_hashes is invalid", "policy");
  }
  const lockfileRecord = manifest.lockfile_hashes as Record<string, unknown>;
  const lockfileKeys = Object.keys(lockfileRecord);
  if (lockfileKeys.length === 0) {
    throw new AttestationError("nitro manifest lockfile_hashes is empty", "policy");
  }
  const lockfileHashes: Record<string, string> = {};
  for (const path of lockfileKeys) {
    const digest = lockfileRecord[path];
    if (!LOCKFILE_PATH.test(path) || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new AttestationError("nitro manifest lockfile_hashes is invalid", "policy");
    }
    Object.defineProperty(lockfileHashes, path, {
      value: digest,
      enumerable: true,
      writable: false,
      configurable: false
    });
  }
  if (manifest.pcrs === null || typeof manifest.pcrs !== "object" || Array.isArray(manifest.pcrs)) {
    throw new AttestationError("nitro manifest has no PCR map", "policy");
  }
  const pcrRecord = manifest.pcrs as Record<string, unknown>;
  const required = ["0", "1", "2"] as const;
  for (const key of Object.keys(pcrRecord)) {
    if (!required.includes(key as (typeof required)[number])) {
      throw new AttestationError("nitro manifest has an unexpected PCR", "policy");
    }
  }
  const values: Record<string, string> = {};
  for (const key of required) {
    const value = pcrRecord[key];
    if (typeof value !== "string" || !/^[0-9a-f]{96}$/.test(value)) {
      throw new AttestationError("nitro manifest PCR is invalid", "policy");
    }
    values[key] = value;
  }
  return {
    version: 1,
    measurement: manifest.measurement,
    source_revision: manifest.source_revision,
    image_sha256: manifest.image_sha256,
    oci_image_digest: manifest.oci_image_digest,
    source_tag: manifest.source_tag,
    build_recipe_sha256: manifest.build_recipe_sha256,
    lockfile_hashes: lockfileHashes,
    pcrs: { 0: values["0"]!, 1: values["1"]!, 2: values["2"]! }
  };
}

function strictJsonErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function verifySignedNitroManifest(pin: NitroPinnedArtifacts): NitroPolicy;
export function verifySignedNitroManifest(
  manifestRaw: string,
  signatureRaw: string,
  publicKeyHex: string
): NitroPolicy;
/**
 * Verify a detached Ed25519 release signature over the exact raw manifest
 * text with the pinned public key, then validate the signed manifest strictly.
 * A placeholder, duplicate key, wrong digest, wrong key, or invalid signature
 * throws AttestationError before Nitro document trust.
 */
export function verifySignedNitroManifest(
  pinOrManifest: NitroPinnedArtifacts | string,
  signatureArg?: string,
  publicKeyArg?: string
): NitroPolicy {
  const pin: NitroPinnedArtifacts =
    typeof pinOrManifest === "string"
      ? {
          manifestRaw: pinOrManifest,
          signatureRaw: signatureArg ?? "",
          publicKeyHex: publicKeyArg ?? ""
        }
      : pinOrManifest;
  if (typeof pin.manifestRaw !== "string" || typeof pin.signatureRaw !== "string") {
    throw new AttestationError("nitro manifest pin is missing raw text", "policy");
  }
  let manifestObject: unknown;
  try {
    manifestObject = parseStrictJson(pin.manifestRaw);
  } catch (error) {
    throw new AttestationError(
      `nitro manifest is not valid strict JSON: ${strictJsonErrorMessage(error)}`,
      "policy"
    );
  }
  if (isPlainRecord(manifestObject) && manifestObject.placeholder === true) {
    throw new AttestationError("nitro manifest is a placeholder", "policy");
  }
  if (typeof pin.publicKeyHex !== "string" || !/^[0-9a-f]{64}$/.test(pin.publicKeyHex)) {
    throw new AttestationError("nitro release public key is invalid", "policy");
  }
  const publicKey = hexDecode(pin.publicKeyHex);
  if (publicKey === null || publicKey.every((byte) => byte === 0)) {
    throw new AttestationError("nitro release public key is invalid", "policy");
  }
  let signatureJson: unknown;
  try {
    signatureJson = parseStrictJson(pin.signatureRaw);
  } catch (error) {
    throw new AttestationError(
      `nitro manifest signature is not valid strict JSON: ${strictJsonErrorMessage(error)}`,
      "policy"
    );
  }
  if (!isPlainRecord(signatureJson)) {
    throw new AttestationError("nitro manifest signature is not an object", "policy");
  }
  const signatureKeys = Object.keys(signatureJson);
  if (
    signatureKeys.length !== SIGNATURE_FIELDS.size ||
    signatureKeys.some((key) => !SIGNATURE_FIELDS.has(key))
  ) {
    throw new AttestationError("nitro manifest signature has invalid fields", "policy");
  }
  if (signatureJson.version !== 1) {
    throw new AttestationError("nitro manifest signature version is unsupported", "policy");
  }
  if (signatureJson.algorithm !== "ed25519") {
    throw new AttestationError("nitro manifest signature algorithm is unsupported", "policy");
  }
  if (
    typeof signatureJson.key_id !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(signatureJson.key_id)
  ) {
    throw new AttestationError("nitro manifest signature key_id is invalid", "policy");
  }
  if (
    typeof signatureJson.manifest_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(signatureJson.manifest_sha256)
  ) {
    throw new AttestationError("nitro manifest signature digest is invalid", "policy");
  }
  const manifestDigest = hexEncode(sha256(utf8(pin.manifestRaw)));
  if (manifestDigest !== signatureJson.manifest_sha256) {
    throw new AttestationError("nitro manifest digest does not match signature", "policy");
  }
  if (
    typeof signatureJson.signature !== "string" ||
    !/^[A-Za-z0-9+/]{86}==$/.test(signatureJson.signature)
  ) {
    throw new AttestationError("nitro manifest signature encoding is invalid", "policy");
  }
  const signatureBytes = base64DecodeFixed(signatureJson.signature, 64);
  if (signatureBytes === null) {
    throw new AttestationError("nitro manifest signature encoding is invalid", "policy");
  }
  let valid = false;
  try {
    valid = ed25519.verify(signatureBytes, utf8(pin.manifestRaw), publicKey, { zip215: false });
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AttestationError("nitro manifest signature is invalid", "policy");
  }
  return parseNitroManifest(manifestObject);
}

function asUint8(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function cborEncode(value: unknown): Uint8Array {
  return new Uint8Array(cbor.encode(value));
}

type NitroDocument = {
  readonly moduleId: string;
  readonly timestamp: number;
  readonly pcrs: ReadonlyMap<number, Uint8Array>;
  readonly certificate: Uint8Array;
  readonly cabundle: readonly Uint8Array[];
  readonly publicKey: Uint8Array | null;
  readonly userData: Uint8Array | null;
  readonly nonce: Uint8Array | null;
};

function parseCoseDocument(raw: Uint8Array): {
  readonly protectedHeader: Uint8Array;
  readonly payload: Uint8Array;
  readonly signature: Uint8Array;
  readonly document: NitroDocument;
} {
  let decoded: unknown;
  try {
    decoded = cbor.decode(raw);
  } catch {
    throw new AttestationError("nitro document is not CBOR", "envelope");
  }
  if (!Array.isArray(decoded) || decoded.length !== 4) {
    throw new AttestationError("nitro document is not COSE Sign1", "envelope");
  }
  const protectedHeader = asUint8(decoded[0]);
  const payload = asUint8(decoded[2]);
  const signature = asUint8(decoded[3]);
  if (protectedHeader === null || payload === null || signature === null) {
    throw new AttestationError("nitro document has invalid COSE fields", "envelope");
  }

  let headers: unknown;
  try {
    headers = cbor.decode(protectedHeader);
  } catch {
    throw new AttestationError("nitro protected header is invalid", "envelope");
  }
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) {
    throw new AttestationError("nitro protected header is invalid", "envelope");
  }
  const alg = (headers as Map<unknown, unknown>).get(1);
  if (alg !== -35) {
    throw new AttestationError("nitro COSE algorithm is not ES384", "quote");
  }

  let body: unknown;
  try {
    body = cbor.decode(payload);
  } catch {
    throw new AttestationError("nitro payload is not CBOR", "quote");
  }
  const get: (key: string) => unknown =
    body instanceof Map
      ? (key) => body.get(key)
      : body !== null && typeof body === "object" && !Array.isArray(body)
        ? (key) => (body as Record<string, unknown>)[key]
        : () => {
            throw new AttestationError("nitro payload is not a map", "quote");
          };
  const moduleId = get("module_id");
  const digest = get("digest");
  const timestamp = get("timestamp");
  const pcrs = get("pcrs");
  const certificate = asUint8(get("certificate"));
  const cabundleRaw = get("cabundle");
  const publicKeyRaw = get("public_key");
  const userDataRaw = get("user_data");
  const nonceRaw = get("nonce");
  if (typeof moduleId !== "string" || moduleId === "") {
    throw new AttestationError("nitro payload has no module id", "quote");
  }
  if (digest !== "SHA384") {
    throw new AttestationError("nitro payload digest is not SHA384", "quote");
  }
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    throw new AttestationError("nitro payload timestamp is invalid", "quote");
  }
  if (!(pcrs instanceof Map)) {
    throw new AttestationError("nitro payload has no PCR map", "quote");
  }
  const normalizedPcrs = new Map<number, Uint8Array>();
  for (const [index, value] of pcrs as Map<unknown, unknown>) {
    const bytes = asUint8(value);
    if (typeof index !== "number" || !Number.isInteger(index) || bytes === null) {
      throw new AttestationError("nitro payload has an invalid PCR", "quote");
    }
    normalizedPcrs.set(index, bytes);
  }
  if (certificate === null) {
    throw new AttestationError("nitro payload has no certificate", "quote");
  }
  if (!Array.isArray(cabundleRaw) || cabundleRaw.length === 0) {
    throw new AttestationError("nitro payload has no cabundle", "quote");
  }
  const cabundle: Uint8Array[] = [];
  for (const item of cabundleRaw) {
    const bytes = asUint8(item);
    if (bytes === null) throw new AttestationError("nitro cabundle is invalid", "quote");
    cabundle.push(bytes);
  }
  const publicKey =
    publicKeyRaw === null || publicKeyRaw === undefined ? null : asUint8(publicKeyRaw);
  if (publicKeyRaw !== null && publicKeyRaw !== undefined && publicKey === null) {
    throw new AttestationError("nitro public key is invalid", "quote");
  }
  const userData = userDataRaw === null || userDataRaw === undefined ? null : asUint8(userDataRaw);
  if (userDataRaw !== null && userDataRaw !== undefined && userData === null) {
    throw new AttestationError("nitro user data is invalid", "quote");
  }
  const nonce = nonceRaw === null || nonceRaw === undefined ? null : asUint8(nonceRaw);
  if (nonceRaw !== null && nonceRaw !== undefined && nonce === null) {
    throw new AttestationError("nitro nonce is invalid", "quote");
  }

  return {
    protectedHeader,
    payload,
    signature,
    document: {
      moduleId,
      timestamp,
      pcrs: normalizedPcrs,
      certificate,
      cabundle,
      publicKey,
      userData,
      nonce
    }
  };
}

function certDer(cert: X509Certificate): Uint8Array {
  return new Uint8Array(cert.rawData);
}

async function verifyCertificateChain(
  document: NitroDocument,
  nowMs: number
): Promise<X509Certificate> {
  const root = new X509Certificate(bytesToArrayBuffer(AWS_NITRO_ROOT_DER));
  if (document.cabundle.length === 0 || !equalBytes(document.cabundle[0]!, certDer(root))) {
    throw new AttestationError(
      "nitro cabundle does not start at the pinned AWS root",
      "provenance"
    );
  }
  let bundle: X509Certificate[];
  let leaf: X509Certificate;
  try {
    bundle = document.cabundle.map((der) => new X509Certificate(bytesToArrayBuffer(der)));
    leaf = new X509Certificate(bytesToArrayBuffer(document.certificate));
  } catch {
    throw new AttestationError("nitro certificate could not be parsed", "provenance");
  }

  const builder = new X509ChainBuilder({ certificates: bundle });
  let chain: X509Certificate[];
  try {
    chain = await builder.build(leaf);
  } catch {
    throw new AttestationError("nitro certificate chain did not verify", "provenance");
  }
  if (chain.length !== document.cabundle.length + 1) {
    throw new AttestationError("nitro certificate chain is incomplete", "provenance");
  }
  const last = chain[chain.length - 1];
  if (!last || !equalBytes(certDer(last), AWS_NITRO_ROOT_DER)) {
    throw new AttestationError(
      "nitro certificate chain does not end at the pinned AWS root",
      "provenance"
    );
  }
  for (const cert of chain) {
    const notBefore = cert.notBefore.getTime();
    const notAfter = cert.notAfter.getTime();
    if (!(notBefore <= nowMs && nowMs <= notAfter)) {
      throw new AttestationError(
        "nitro certificate is outside its validity window",
        "provenance",
        "rejected"
      );
    }
  }
  return leaf;
}

async function verifyCoseSignature(
  protectedHeader: Uint8Array,
  payload: Uint8Array,
  signature: Uint8Array,
  leaf: X509Certificate
): Promise<void> {
  const sigStructure = cborEncode([
    "Signature1",
    new Uint8Array(protectedHeader),
    new Uint8Array(0),
    new Uint8Array(payload)
  ]);
  let publicKey: CryptoKey;
  try {
    publicKey = await leaf.publicKey.export();
  } catch {
    throw new AttestationError("nitro leaf key is not usable", "quote");
  }
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-384" },
      publicKey,
      bytesToArrayBuffer(signature),
      bytesToArrayBuffer(sigStructure)
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new AttestationError("nitro COSE signature is invalid", "quote");
}

export type NitroExpectedPolicy = {
  readonly measurement: string;
  readonly pcrs: { readonly 0: string; readonly 1: string; readonly 2: string };
};

export type NitroExpected = {
  readonly nonce: Uint8Array;
  readonly sessionPublicKey: Uint8Array;
  /** Present for policy-bound verification; absent verifies the quote alone. */
  readonly policy?: NitroExpectedPolicy;
  readonly nowMs: number;
};

export type NitroVerified = {
  readonly moduleId: string;
  readonly timestamp: number;
  readonly pcrs: { readonly 0: string; readonly 1: string; readonly 2: string };
  readonly measurement: string;
};

export async function verifyNitroDocument(
  documentBytes: Uint8Array,
  expected: NitroExpected
): Promise<NitroVerified> {
  const parsed = parseCoseDocument(documentBytes);
  const leaf = await verifyCertificateChain(parsed.document, expected.nowMs);
  await verifyCoseSignature(parsed.protectedHeader, parsed.payload, parsed.signature, leaf);

  const { document } = parsed;
  if (document.nonce === null || !equalBytes(document.nonce, expected.nonce)) {
    throw new AttestationError("nitro nonce does not match the requested nonce", "quote");
  }
  if (document.publicKey === null || !equalBytes(document.publicKey, expected.sessionPublicKey)) {
    throw new AttestationError("nitro public key does not match the session key", "quote");
  }
  if (document.userData !== null && document.userData.byteLength !== 0) {
    throw new AttestationError("nitro user data must be empty", "quote");
  }

  const values: Record<"0" | "1" | "2", string> = { 0: "", 1: "", 2: "" };
  for (const index of [0, 1, 2] as const) {
    const have = document.pcrs.get(index);
    if (have === undefined) {
      throw new AttestationError(`nitro PCR${index} is missing`, "policy");
    }
    const hex = hexEncode(have);
    if (expected.policy !== undefined && hex !== expected.policy.pcrs[index]) {
      throw new AttestationError(`nitro PCR${index} does not match the pinned policy`, "policy");
    }
    values[index] = hex;
  }

  return {
    moduleId: document.moduleId,
    timestamp: document.timestamp,
    pcrs: values,
    measurement: expected.policy?.measurement ?? ""
  };
}
