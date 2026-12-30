import { describe, expect, test } from "bun:test";
import {
  ACCOUNT_SECRET_BYTES,
  ENVELOPE_BYTES,
  ENVELOPE_HEADER_BYTES,
  ENVELOPE_VERSION,
  TINFOIL_CACHE_INFO,
  AccountSecretError,
  base58Decode,
  base58Encode,
  decodeRecoveryKey,
  deriveAccountSigningKey,
  deriveKek,
  deriveLocator,
  deriveLocatorBytes,
  deriveOwnerSecret,
  deriveRelayAuthKey,
  deriveTinfoilCacheSecret,
  encodeRecoveryKey,
  formatRecoveryKey,
  generateAccountSecret,
  generateRecoveryKey,
  openEnvelope,
  parseEnvelope,
  sealEnvelope,
  serializeEnvelopeHeader
} from "./accountSecret";

const ACCOUNT_SECRET = Uint8Array.from({ length: 32 }, (_, index) => index);
const RECOVERY_KEY = Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index);
const SALT = Uint8Array.from({ length: 16 }, (_, index) => 0x40 + index);
const NONCE = Uint8Array.from({ length: 24 }, (_, index) => 0x50 + index);

const FIXED_ENVELOPE_HEX =
  "0101404142434445464748494a4b4c4d4e4f00004c0000000002011c848cf57b12f0af9b11ca29b6c62996252323bc58d7ac3a02d5cc59bf3558ef505152535455565758595a5b5c5d5e5f606162636465666703f25107dde021bb4c09ab79725a113be3a1746b0ac46f44dc2582ae7a0390e3f248c5784caed49bdaa488d7b5887313";

function fixedEnvelope(): Uint8Array {
  return sealEnvelope({
    accountSecret: ACCOUNT_SECRET,
    recoveryKey: RECOVERY_KEY,
    salt: SALT,
    nonce: NONCE
  });
}

function expectCode(run: () => unknown, code: AccountSecretError["code"]): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AccountSecretError);
    expect((error as AccountSecretError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("base58 recovery key", () => {
  test("round-trips a known base58 vector", () => {
    const text = new TextEncoder().encode("Hello World!");
    expect(base58Encode(text)).toBe("2NEpo7TZRRrLZSi2U");
    expect(base58Decode("2NEpo7TZRRrLZSi2U")).toEqual(text);
  });

  test("encodes 32 random bytes as 36 payload bytes with a checksum", () => {
    const encoded = encodeRecoveryKey(RECOVERY_KEY);
    expect(encoded).toBe("F9hnD6sLacskNWeRQqZDUZDaRa12QjSZGXwqSuEe6C51EbsAc");
    expect(decodeRecoveryKey(encoded)).toEqual(RECOVERY_KEY);
    expect(formatRecoveryKey(encoded)).toBe(
      "F9hn D6sL acsk NWeR QqZD UZDa Ra12 QjSZ GXwq SuEe 6C51 EbsA c"
    );
  });

  test("accepts the grouped display form", () => {
    const encoded = encodeRecoveryKey(RECOVERY_KEY);
    expect(decodeRecoveryKey(formatRecoveryKey(encoded))).toEqual(RECOVERY_KEY);
  });

  test("rejects a bad checksum before any KDF work", () => {
    const payload = Uint8Array.from([...RECOVERY_KEY, 0, 0, 0, 0]);
    const bad = base58Encode(payload);
    expectCode(() => decodeRecoveryKey(bad), "checksum");
  });

  test("rejects malformed base58 and the wrong length", () => {
    expectCode(() => decodeRecoveryKey("0OIl"), "invalid-recovery-key");
    expectCode(() => decodeRecoveryKey(base58Encode(RECOVERY_KEY)), "invalid-recovery-key");
  });

  test("generates 32-byte secrets from the injected random source", () => {
    const random = (length: number) => new Uint8Array(length).fill(9);
    expect(generateAccountSecret(random)).toHaveLength(ACCOUNT_SECRET_BYTES);
    expect(generateRecoveryKey(random)).toHaveLength(32);
  });
});

describe("envelope v1", () => {
  test("matches the exact 131-byte fixed vector", () => {
    const envelope = fixedEnvelope();
    const hex = Array.from(envelope, (byte) => byte.toString(16).padStart(2, "0")).join("");
    expect(envelope).toHaveLength(ENVELOPE_BYTES);
    expect(ENVELOPE_BYTES).toBe(131);
    expect(hex).toBe(FIXED_ENVELOPE_HEX);
  });

  test("seals and opens the same Account Secret", () => {
    const envelope = fixedEnvelope();
    expect(openEnvelope(envelope, RECOVERY_KEY)).toEqual(ACCOUNT_SECRET);
  });

  test("rejects a wrong recovery key at the AEAD", () => {
    const envelope = fixedEnvelope();
    const wrong = new Uint8Array(32).fill(0xff);
    expectCode(() => openEnvelope(envelope, wrong), "wrong-key");
  });

  test("one-bit change in the header fails the AEAD", () => {
    const envelope = fixedEnvelope();
    // Flip the low bit of the Argon2 m field. The header is AAD and the KEK
    // parameters also change, so decryption must fail rather than return bytes.
    envelope[21] = envelope[21]! ^ 0x01;
    expectCode(() => openEnvelope(envelope, RECOVERY_KEY), "wrong-key");
  });

  test("an unsupported version or KDF fails before the AEAD", () => {
    const version = fixedEnvelope();
    version[0] = 2;
    expectCode(() => openEnvelope(version, RECOVERY_KEY), "unsupported-version");

    const kdf = fixedEnvelope();
    kdf[1] = 2;
    expectCode(() => openEnvelope(kdf, RECOVERY_KEY), "unsupported-kdf");
  });

  test("header parse and serialize are byte-exact", () => {
    const parsed = parseEnvelope(fixedEnvelope());
    expect(parsed.aad).toHaveLength(ENVELOPE_HEADER_BYTES);
    expect(parsed.aad).toHaveLength(59);
    expect(parsed.nonce).toEqual(NONCE);
    expect(parsed.ciphertext).toHaveLength(48);
    expect(serializeEnvelopeHeader(parsed.header)).toEqual(parsed.aad);
    expect(parsed.header.version).toBe(ENVELOPE_VERSION);
    expect(parsed.header.m).toBe(19_456);
    expect(parsed.header.t).toBe(2);
    expect(parsed.header.p).toBe(1);
  });

  test("the locator is derived from the raw recovery-key bytes", () => {
    const locator = deriveLocator(RECOVERY_KEY);
    expect(locator).toBe("HISM9XsS8K-bEcoptsYpliUjI7xY16w6AtXMWb81WO8");
    expect(locator).toHaveLength(43);
    expect(deriveLocatorBytes(RECOVERY_KEY)).toHaveLength(32);
    expect(deriveLocator(RECOVERY_KEY)).not.toBe(deriveLocator(new Uint8Array(32).fill(1)));
  });

  test("envelope bytes bind the header and cannot be silently swapped", () => {
    const first = fixedEnvelope();
    const second = sealEnvelope({
      accountSecret: ACCOUNT_SECRET,
      recoveryKey: new Uint8Array(32).fill(3),
      salt: SALT,
      nonce: NONCE
    });
    const mixed = new Uint8Array(first);
    mixed.set(second.slice(0, ENVELOPE_HEADER_BYTES), 0);
    expectCode(() => openEnvelope(mixed, RECOVERY_KEY), "wrong-key");
  });
});

describe("Account Secret derivations", () => {
  test("derive the fixed owner, signing and relay keys", () => {
    expect(Buffer.from(deriveOwnerSecret(ACCOUNT_SECRET)).toString("hex")).toBe(
      "bf1cdd6321dbade45955113495f1d4174a76d0f11259473440f64f44e94318a4"
    );
    expect(Buffer.from(deriveAccountSigningKey(ACCOUNT_SECRET)).toString("hex")).toBe(
      "c5f02c4464b32a68e9ba8aa5a42e8b90a946ae66413820d67eeef826debebcc0"
    );
    expect(Buffer.from(deriveRelayAuthKey(ACCOUNT_SECRET)).toString("hex")).toBe(
      "09a1dca428b4630160add8f1423d883d0716d221061747b9f9d4aedf4869be8d"
    );
  });

  test("the KEK is Argon2id over the raw recovery-key bytes", () => {
    const parsed = parseEnvelope(fixedEnvelope());
    const kek = deriveKek(RECOVERY_KEY, parsed.header);
    expect(Buffer.from(kek).toString("hex")).toBe(
      "f43e930e4c084a1638d6de29e95101393f4d12d7a7d530dd4588afc6e9de6f79"
    );
  });

  test("different Account Secrets derive different owner keys", () => {
    const other = new Uint8Array(32).fill(1);
    expect(deriveOwnerSecret(other)).not.toEqual(deriveOwnerSecret(ACCOUNT_SECRET));
    expect(deriveAccountSigningKey(other)).not.toEqual(deriveAccountSigningKey(ACCOUNT_SECRET));
    expect(deriveRelayAuthKey(other)).not.toEqual(deriveRelayAuthKey(ACCOUNT_SECRET));
  });

  test("derives a deterministic 64-hex prompt-cache secret", () => {
    expect(new TextDecoder().decode(TINFOIL_CACHE_INFO)).toBe("confide/tinfoil-cache-secret/v1");

    const secret = deriveTinfoilCacheSecret(ACCOUNT_SECRET);
    expect(secret).toBe("37fbd967f87cca7ea34e1034bc41975bacfe2cf2f5cf872a419dfe50b6b6e480");
    expect(secret).toHaveLength(64);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveTinfoilCacheSecret(ACCOUNT_SECRET)).toBe(secret);
  });

  test("the prompt-cache secret differs from the other derivations", () => {
    const secret = deriveTinfoilCacheSecret(ACCOUNT_SECRET);
    expect(secret).not.toBe(Buffer.from(deriveOwnerSecret(ACCOUNT_SECRET)).toString("hex"));
    expect(secret).not.toBe(Buffer.from(deriveAccountSigningKey(ACCOUNT_SECRET)).toString("hex"));
    expect(secret).not.toBe(Buffer.from(deriveRelayAuthKey(ACCOUNT_SECRET)).toString("hex"));
    expect(deriveTinfoilCacheSecret(new Uint8Array(32).fill(1))).not.toBe(secret);
  });

  test("pads a derived zero byte as two hex digits", () => {
    const secret = new Uint8Array(32).fill(9);
    secret[1] = 0;
    expect(deriveTinfoilCacheSecret(secret)).toBe(
      "64487792f887d126a5490fdc2c55cc456c1b58c5b6d77ea84df7c0abb4a0d7a1"
    );
  });

  test("rejects a prompt-cache derivation from the wrong secret length", () => {
    expectCode(() => deriveTinfoilCacheSecret(new Uint8Array(0)), "invalid-account-secret");
    expectCode(() => deriveTinfoilCacheSecret(new Uint8Array(31)), "invalid-account-secret");
    expectCode(() => deriveTinfoilCacheSecret(new Uint8Array(33)), "invalid-account-secret");
    expectCode(() => deriveTinfoilCacheSecret(new Uint8Array(64)), "invalid-account-secret");
  });
});
