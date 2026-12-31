import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import * as cbor from "cbor2";
import {
  base64Decode,
  base64Encode,
  base64urlDecode,
  base64urlEncode,
  hexDecode,
  hexEncode,
  utf8
} from "./bytes";
import { verifyAttestationResponse, DEV_MEASUREMENT } from "./attestation";
import { verifyAttestationResponseWithTestPin } from "./attestationTestSupport";
import { AttestationError, ConfigurationError } from "./errors";
import {
  parseNitroManifest,
  verifyNitroDocument,
  verifySignedNitroManifest,
  type NitroPinnedArtifacts
} from "./nitro";

process.env.COTTAGE_ATTESTATION_TEST_PIN = "1";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../services/core-proxy/spec/vectors/dev-attestation.json", import.meta.url),
    "utf8"
  )
) as {
  root_public_key_b64: string;
  root_public_key_b64_std: string;
  measurement: string;
  nonce: string;
  session_id: string;
  session_public_key: string;
  valid: { document: string; issued_at: number; expires_at: number };
  expired: { document: string; issued_at: number; expires_at: number };
  different_measurement: { document: string; issued_at: number; expires_at: number };
};

function devResponse(document: string, expiresAt: number, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    mode: "dev",
    session_id: vectors.session_id,
    session_public_key: vectors.session_public_key,
    attestation_document: document,
    expires_at: expiresAt,
    ...overrides
  });
}

test("dev attestation vector verifies and summarises the pinned measurement", async () => {
  const nowMs = (vectors.valid.issued_at + 1) * 1000;
  const verified = await verifyAttestationResponse(
    devResponse(vectors.valid.document, vectors.valid.expires_at),
    {
      expectedNonce: base64urlDecode(vectors.nonce)!,
      nowMs,
      devRoot: vectors.root_public_key_b64,
      host: "core.example.test"
    }
  );
  expect(verified.mode).toBe("dev");
  expect(verified.measurement).toBe(DEV_MEASUREMENT);
  expect(hexEncode(verified.sessionId)).toBe(hexEncode(base64urlDecode(vectors.session_id)!));
  expect(verified.report.toJSON().verified_facts?.code_digest).toMatch(/^[0-9a-f]{64}$/);
  expect(verified.report.toJSON().metadata.host).toBe("core.example.test");

  const stdRoot = await verifyAttestationResponse(
    devResponse(vectors.valid.document, vectors.valid.expires_at),
    {
      expectedNonce: base64urlDecode(vectors.nonce)!,
      nowMs,
      devRoot: vectors.root_public_key_b64_std
    }
  );
  expect(stdRoot.measurement).toBe(DEV_MEASUREMENT);
});

test("dev attestation fails closed without a root or with an invalid root", async () => {
  const options = {
    expectedNonce: base64urlDecode(vectors.nonce)!,
    nowMs: (vectors.valid.issued_at + 1) * 1000
  };
  await expect(
    verifyAttestationResponse(
      devResponse(vectors.valid.document, vectors.valid.expires_at),
      options
    )
  ).rejects.toBeInstanceOf(ConfigurationError);
  await expect(
    verifyAttestationResponse(devResponse(vectors.valid.document, vectors.valid.expires_at), {
      ...options,
      devRoot: "not-base64!"
    })
  ).rejects.toBeInstanceOf(ConfigurationError);
  await expect(
    verifyAttestationResponse(devResponse(vectors.valid.document, vectors.valid.expires_at), {
      ...options,
      devRoot: base64urlEncode(new Uint8Array(32))
    })
  ).rejects.toBeInstanceOf(AttestationError);
});

test("dev attestation rejects a wrong nonce, session key, or signature", async () => {
  const nowMs = (vectors.valid.issued_at + 1) * 1000;
  await expect(
    verifyAttestationResponse(devResponse(vectors.valid.document, vectors.valid.expires_at), {
      expectedNonce: new Uint8Array(32).fill(9),
      nowMs,
      devRoot: vectors.root_public_key_b64
    })
  ).rejects.toThrow(/nonce/);

  await expect(
    verifyAttestationResponse(
      devResponse(vectors.valid.document, vectors.valid.expires_at, {
        session_public_key: base64urlEncode(new Uint8Array(32).fill(3))
      }),
      {
        expectedNonce: base64urlDecode(vectors.nonce)!,
        nowMs,
        devRoot: vectors.root_public_key_b64
      }
    )
  ).rejects.toThrow(/session key/);

  const wrapper = JSON.parse(new TextDecoder().decode(base64Decode(vectors.valid.document)!)) as {
    payload: string;
    signature: string;
  };
  const signature = base64Decode(wrapper.signature)!;
  signature[0] = (signature[0] ?? 0) ^ 0x01;
  const badDocument = base64Encode(
    new TextEncoder().encode(
      JSON.stringify({ payload: wrapper.payload, signature: base64Encode(signature) })
    )
  );
  await expect(
    verifyAttestationResponse(devResponse(badDocument, vectors.valid.expires_at), {
      expectedNonce: base64urlDecode(vectors.nonce)!,
      nowMs,
      devRoot: vectors.root_public_key_b64
    })
  ).rejects.toThrow(/signature/);
});

test("dev attestation rejects a different measurement and expired or not-yet-valid documents", async () => {
  const root = vectors.root_public_key_b64;
  const expectedNonce = base64urlDecode(vectors.nonce)!;
  await expect(
    verifyAttestationResponse(
      devResponse(vectors.different_measurement.document, vectors.different_measurement.expires_at),
      { expectedNonce, nowMs: (vectors.different_measurement.issued_at + 1) * 1000, devRoot: root }
    )
  ).rejects.toThrow(/measurement/);

  await expect(
    verifyAttestationResponse(devResponse(vectors.expired.document, vectors.expired.expires_at), {
      expectedNonce,
      nowMs: (vectors.expired.expires_at + 300) * 1000,
      devRoot: root
    })
  ).rejects.toThrow(/expired/);

  await expect(
    verifyAttestationResponse(devResponse(vectors.valid.document, vectors.valid.expires_at), {
      expectedNonce,
      nowMs: (vectors.valid.issued_at - 301) * 1000,
      devRoot: root
    })
  ).rejects.toThrow(/not yet valid/);

  await expect(
    verifyAttestationResponse(devResponse(vectors.valid.document, vectors.valid.issued_at + 1), {
      expectedNonce,
      nowMs: (vectors.valid.issued_at + 1 + 301) * 1000,
      devRoot: root
    })
  ).rejects.toThrow(/expired/);
});

test("off mode and malformed attestation responses are rejected for browsers", async () => {
  await expect(
    verifyAttestationResponse(
      JSON.stringify({
        version: 1,
        mode: "off",
        session_id: vectors.session_id,
        session_public_key: vectors.session_public_key,
        attestation_document: vectors.valid.document,
        expires_at: vectors.valid.expires_at
      }),
      {
        expectedNonce: base64urlDecode(vectors.nonce)!,
        nowMs: (vectors.valid.issued_at + 1) * 1000,
        devRoot: vectors.root_public_key_b64
      }
    )
  ).rejects.toThrow(/off mode/);
  await expect(
    verifyAttestationResponse("not json", {
      expectedNonce: base64urlDecode(vectors.nonce)!,
      devRoot: vectors.root_public_key_b64
    })
  ).rejects.toBeInstanceOf(AttestationError);
});

const fixtureMeta = JSON.parse(
  readFileSync(
    new URL("../../../services/core-proxy/spec/fixtures/nitro-attestation.json", import.meta.url),
    "utf8"
  )
) as {
  nonce_utf8: string;
  timestamp_ms: number;
  pcr0: string;
  pcr1: string;
  pcr2: string;
  nonce_b64url: string;
  public_key_b64url: string;
};
const fixtureDocument = base64Decode(
  readFileSync(
    new URL("../../../services/core-proxy/spec/fixtures/nitro-attestation.b64", import.meta.url),
    "utf8"
  ).trim()
)!;
const RELEASE_BINDINGS = {
  source_revision: "0123456789abcdef0123456789abcdef01234567",
  image_sha256: "cd".repeat(32),
  oci_image_digest: `sha256:${"ef".repeat(32)}`,
  source_tag: "core-proxy-v0.1.0",
  build_recipe_sha256: "12".repeat(32),
  lockfile_hashes: {
    "bun.lock": "34".repeat(32),
    "services/core-proxy/go.sum": "56".repeat(32)
  }
} as const;

const fixturePolicy = parseNitroManifest({
  version: 1,
  measurement: "nitro-test-fixture",
  placeholder: false,
  ...RELEASE_BINDINGS,
  pcrs: { "0": fixtureMeta.pcr0, "1": fixtureMeta.pcr1, "2": fixtureMeta.pcr2 }
});

const testManifestRaw = readFileSync(
  new URL(
    "../../../services/core-proxy/measurements/test-vectors/nitro-manifest.test-release.json",
    import.meta.url
  ),
  "utf8"
);
const testSignatureRaw = readFileSync(
  new URL(
    "../../../services/core-proxy/measurements/test-vectors/nitro-manifest.test-release.sig.json",
    import.meta.url
  ),
  "utf8"
);
const testPublicKeyHex = readFileSync(
  new URL(
    "../../../services/core-proxy/measurements/test-vectors/test-release-public-key.hex",
    import.meta.url
  ),
  "utf8"
).trim();
const testSeed = hexDecode(
  readFileSync(
    new URL(
      "../../../services/core-proxy/measurements/test-vectors/test-signing-seed.hex",
      import.meta.url
    ),
    "utf8"
  ).trim()
)!;
const testPin: NitroPinnedArtifacts = {
  manifestRaw: testManifestRaw,
  signatureRaw: testSignatureRaw,
  publicKeyHex: testPublicKeyHex
};

function signWithTestKey(manifestRaw: string): string {
  const signature = base64Encode(ed25519.sign(utf8(manifestRaw), testSeed));
  return `${JSON.stringify(
    {
      version: 1,
      algorithm: "ed25519",
      key_id: "test-only-synthetic-key",
      manifest_sha256: hexEncode(sha256(utf8(manifestRaw))),
      signature
    },
    null,
    2
  )}\n`;
}

function signedTestPin(manifestRaw: string): NitroPinnedArtifacts {
  return {
    manifestRaw,
    signatureRaw: signWithTestKey(manifestRaw),
    publicKeyHex: testPublicKeyHex
  };
}

function nitroResponse(): string {
  return JSON.stringify({
    version: 1,
    mode: "nitro",
    session_id: base64urlEncode(new Uint8Array(16).fill(1)),
    session_public_key: fixtureMeta.public_key_b64url,
    attestation_document: base64Encode(fixtureDocument),
    expires_at: Math.floor(fixtureMeta.timestamp_ms / 1000) + 300
  });
}
const fixturePublicKey = base64urlDecode(fixtureMeta.public_key_b64url)!;
const fixtureNonce = base64urlDecode(fixtureMeta.nonce_b64url)!;

test("real Nitro fixture verifies against the pinned AWS root with an injectable clock", async () => {
  expect(new TextDecoder().decode(fixtureNonce)).toBe(fixtureMeta.nonce_utf8);
  const verified = await verifyNitroDocument(fixtureDocument, {
    nonce: fixtureNonce,
    sessionPublicKey: fixturePublicKey,
    policy: fixturePolicy,
    nowMs: fixtureMeta.timestamp_ms
  });
  expect(verified.measurement).toBe("nitro-test-fixture");
  expect(verified.pcrs[0]).toBe(fixtureMeta.pcr0);
  expect(verified.pcrs[1]).toBe(fixtureMeta.pcr1);
  expect(verified.pcrs[2]).toBe(fixtureMeta.pcr2);
});

test("Nitro fixture rejects wrong nonce, wrong session key, wrong PCR, tampered signature, and expired clock", async () => {
  const base = {
    nonce: fixtureNonce,
    sessionPublicKey: fixturePublicKey,
    policy: fixturePolicy,
    nowMs: fixtureMeta.timestamp_ms
  };
  await expect(
    verifyNitroDocument(fixtureDocument, { ...base, nonce: new Uint8Array(32).fill(7) })
  ).rejects.toThrow(/nonce/);

  await expect(
    verifyNitroDocument(fixtureDocument, {
      ...base,
      sessionPublicKey: new Uint8Array(32).fill(7)
    })
  ).rejects.toThrow(/public key/);

  const wrongPolicy = parseNitroManifest({
    version: 1,
    measurement: "wrong",
    placeholder: false,
    ...RELEASE_BINDINGS,
    pcrs: {
      "0": "00".repeat(48),
      "1": fixtureMeta.pcr1,
      "2": fixtureMeta.pcr2
    }
  });
  await expect(
    verifyNitroDocument(fixtureDocument, { ...base, policy: wrongPolicy })
  ).rejects.toThrow(/PCR0/);

  const doc = cbor.decode(fixtureDocument) as unknown[];
  const signature = new Uint8Array(doc[3] as Uint8Array);
  signature[0] = (signature[0] ?? 0) ^ 0x01;
  const tampered = new Uint8Array(
    cbor.encode([
      "Signature1",
      new Uint8Array(doc[0] as Uint8Array),
      new Uint8Array(0),
      new Uint8Array(doc[2] as Uint8Array)
    ])
  );
  // Flip a byte in the outer COSE signature array by re-encoding the document.
  const outer = [
    new Uint8Array(doc[0] as Uint8Array),
    doc[1],
    new Uint8Array(doc[2] as Uint8Array),
    signature
  ];
  void tampered;
  const tamperedDoc = new Uint8Array(cbor.encode(outer));
  await expect(verifyNitroDocument(tamperedDoc, base)).rejects.toThrow(/signature/);

  // A cabundle that does not end at the pinned AWS root is rejected before any
  // signature or PCR can be trusted.
  const decodedPayload = cbor.decode(doc[2] as Uint8Array) as Record<string, unknown>;
  const badBundle = {
    ...decodedPayload,
    cabundle: (decodedPayload.cabundle as Uint8Array[]).slice(1)
  };
  const badChainDoc = new Uint8Array(
    cbor.encode([
      new Uint8Array(doc[0] as Uint8Array),
      doc[1],
      new Uint8Array(cbor.encode(badBundle)),
      new Uint8Array(doc[3] as Uint8Array)
    ])
  );
  await expect(verifyNitroDocument(badChainDoc, base)).rejects.toThrow(/root/);

  // One day after the fixture, its leaf certificate is outside its validity window.
  await expect(
    verifyNitroDocument(fixtureDocument, {
      ...base,
      nowMs: fixtureMeta.timestamp_ms + 24 * 60 * 60 * 1000
    })
  ).rejects.toThrow(/validity/);
});

test("placeholder and incomplete Nitro manifests fail closed", () => {
  const placeholder = {
    version: 1,
    measurement: "unreleased-placeholder",
    placeholder: true,
    pcrs: {}
  };
  expect(() => parseNitroManifest(placeholder)).toThrow(/placeholder/);
  expect(() =>
    parseNitroManifest({
      version: 1,
      measurement: "m",
      placeholder: false,
      ...RELEASE_BINDINGS,
      pcrs: { "0": fixtureMeta.pcr0 }
    })
  ).toThrow(/PCR/);
  expect(() =>
    parseNitroManifest({
      version: 1,
      measurement: "m",
      placeholder: false,
      ...RELEASE_BINDINGS,
      pcrs: {
        "0": fixtureMeta.pcr0,
        "1": fixtureMeta.pcr1,
        "2": fixtureMeta.pcr2,
        "3": "00".repeat(48)
      }
    })
  ).toThrow(/unexpected/);
});

test("Nitro manifest parser matches the schema strictly", () => {
  const valid = {
    version: 1,
    measurement: "m",
    placeholder: false,
    ...RELEASE_BINDINGS,
    pcrs: { "0": fixtureMeta.pcr0, "1": fixtureMeta.pcr1, "2": fixtureMeta.pcr2 }
  };
  expect(parseNitroManifest(valid).measurement).toBe("m");
  expect(parseNitroManifest({ ...valid, measurement: "m".repeat(128) }).measurement).toBe(
    "m".repeat(128)
  );
  expect(() => parseNitroManifest({ ...valid, placeholder: undefined })).toThrow(/placeholder/);
  expect(() =>
    parseNitroManifest({
      ...valid,
      pcrs: { ...valid.pcrs, "0": fixtureMeta.pcr0.toUpperCase() }
    })
  ).toThrow(/PCR/);
  expect(() => parseNitroManifest({ ...valid, extra: true })).toThrow(/unexpected/);
  expect(() => parseNitroManifest({ ...valid, measurement: "m".repeat(129) })).toThrow(
    /measurement/
  );
  expect(() => parseNitroManifest({ ...valid, source_revision: "ABCDEF0" })).toThrow(
    /source_revision/
  );
  expect(() => parseNitroManifest({ ...valid, image_sha256: "AB".repeat(32) })).toThrow(
    /image_sha256/
  );
  expect(() =>
    parseNitroManifest({
      ...valid,
      pcrs: { "0": fixtureMeta.pcr0, "1": fixtureMeta.pcr1 }
    })
  ).toThrow(/PCR/);
});

test("Nitro attestation without a verified release policy rejects before trusting a key", async () => {
  await expect(
    verifyAttestationResponse(
      JSON.stringify({
        version: 1,
        mode: "nitro",
        session_id: base64urlEncode(new Uint8Array(16).fill(1)),
        session_public_key: fixtureMeta.public_key_b64url,
        attestation_document: base64Encode(fixtureDocument),
        expires_at: Math.floor(fixtureMeta.timestamp_ms / 1000) + 300
      }),
      {
        expectedNonce: new Uint8Array(32).fill(2),
        nowMs: fixtureMeta.timestamp_ms
      }
    )
  ).rejects.toThrow(/release policy is required/);
  await expect(
    verifyAttestationResponseWithTestPin(
      JSON.stringify({
        version: 1,
        mode: "nitro",
        session_id: base64urlEncode(new Uint8Array(16).fill(1)),
        session_public_key: fixtureMeta.public_key_b64url,
        attestation_document: base64Encode(fixtureDocument),
        expires_at: Math.floor(fixtureMeta.timestamp_ms / 1000) + 300
      }),
      {
        expectedNonce: new Uint8Array(32).fill(2),
        nowMs: fixtureMeta.timestamp_ms
      },
      testPin
    )
  ).rejects.toThrow(/release policy is required/);
});

test("shared synthetic signed manifest fixture verifies and retains release bindings", () => {
  const policy = verifySignedNitroManifest(testPin);
  expect(policy.measurement).toBe("synthetic-test-release");
  expect(policy.source_revision).toBe("0123456789abcdef0123456789abcdef01234567");
  expect(policy.image_sha256).toBe("cc".repeat(32));
  expect(policy.oci_image_digest).toBe(`sha256:${"e".repeat(64)}`);
  expect(policy.source_tag).toBe("core-proxy-v0.1.0");
  expect(policy.build_recipe_sha256).toBe("12".repeat(32));
  expect(policy.lockfile_hashes["bun.lock"]).toBe("34".repeat(32));
  expect(policy.lockfile_hashes["services/core-proxy/go.sum"]).toBe("56".repeat(32));
  expect(policy.pcrs[0]).toBe("ab".repeat(48));
  expect(verifySignedNitroManifest(signedTestPin(testManifestRaw)).measurement).toBe(
    "synthetic-test-release"
  );
  expect(testPublicKeyHex).toBe(hexEncode(ed25519.getPublicKey(testSeed)));
  expect(signWithTestKey(testManifestRaw)).toBe(testSignatureRaw);
  expect(() =>
    verifySignedNitroManifest(
      signedTestPin(
        readFileSync(
          new URL("../../../services/core-proxy/measurements/nitro-manifest.json", import.meta.url),
          "utf8"
        )
      )
    )
  ).toThrow(/placeholder/);
});

test("signed manifest verification rejects mutated bytes, wrong signature/key, and bad sidecar schema", () => {
  expect(() =>
    verifySignedNitroManifest({ ...testPin, manifestRaw: `${testManifestRaw} ` })
  ).toThrow(/digest|signature/);
  expect(() => verifySignedNitroManifest({ ...testPin, publicKeyHex: "01".repeat(32) })).toThrow(
    /signature/
  );
  expect(() =>
    verifySignedNitroManifest({ ...testPin, publicKeyHex: testPublicKeyHex.toUpperCase() })
  ).toThrow(/public key/);
  expect(() => verifySignedNitroManifest({ ...testPin, publicKeyHex: "00".repeat(32) })).toThrow(
    /public key/
  );
  expect(() => verifySignedNitroManifest({ ...testPin, publicKeyHex: "not-hex" })).toThrow(
    /public key/
  );

  const sig = JSON.parse(testSignatureRaw) as Record<string, unknown>;
  const signature = String(sig.signature);
  // Non-canonical scalar S + L: accepted by ZIP-215 permissive verification,
  // rejected by strict RFC 8032 verification (matches Rust verify_strict).
  const order = (1n << 252n) + 27742317777372353535851937790883648493n;
  const sigBytes = base64Decode(signature)!;
  let scalar = 0n;
  for (let index = 0; index < 32; index += 1) {
    scalar |= BigInt(sigBytes[32 + index]!) << (8n * BigInt(index));
  }
  const malleated = scalar + order;
  const malleatedBytes = sigBytes.slice();
  for (let index = 0; index < 32; index += 1) {
    malleatedBytes[32 + index] = Number((malleated >> (8n * BigInt(index))) & 0xffn);
  }
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: JSON.stringify({ ...sig, signature: base64Encode(malleatedBytes) })
    })
  ).toThrow(/signature/);
  const flipped = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: JSON.stringify({ ...sig, signature: flipped })
    })
  ).toThrow(/signature/);
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: JSON.stringify({ ...sig, manifest_sha256: "00".repeat(32) })
    })
  ).toThrow(/digest/);
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: JSON.stringify({ ...sig, version: 2 })
    })
  ).toThrow(/version/);
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: JSON.stringify({ ...sig, algorithm: "ed448" })
    })
  ).toThrow(/algorithm/);
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: JSON.stringify({ ...sig, key_id: "bad key id" })
    })
  ).toThrow(/key_id/);
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: JSON.stringify({ ...sig, extra: true })
    })
  ).toThrow(/fields/);
  expect(() =>
    verifySignedNitroManifest({
      ...testPin,
      signatureRaw: testSignatureRaw.replace('"version": 1,', '"version": 1,\n  "version": 1,')
    })
  ).toThrow(/duplicate/);
  expect(() => verifySignedNitroManifest({ ...testPin, signatureRaw: "{not json" })).toThrow(
    /signature/
  );
});

test("a validly signed placeholder manifest is still refused", () => {
  const placeholderRaw = readFileSync(
    new URL("../../../services/core-proxy/measurements/nitro-manifest.json", import.meta.url),
    "utf8"
  );
  expect(() => verifySignedNitroManifest(signedTestPin(placeholderRaw))).toThrow(/placeholder/);
});

test("signed manifests reject unknown fields, duplicate keys, uppercase hex, and wrong PCR length", () => {
  const parsed = JSON.parse(testManifestRaw) as Record<string, unknown>;

  const unknownRaw = `${JSON.stringify({ ...parsed, extra: true }, null, 2)}\n`;
  expect(() => verifySignedNitroManifest(signedTestPin(unknownRaw))).toThrow(/unexpected/);

  const duplicateRaw = testManifestRaw.replace('"version": 1,', '"version": 1,\n  "version": 1,');
  expect(() => verifySignedNitroManifest(signedTestPin(duplicateRaw))).toThrow(/duplicate/);

  const uppercaseRaw = `${JSON.stringify(
    { ...parsed, image_sha256: String(parsed.image_sha256).toUpperCase() },
    null,
    2
  )}\n`;
  expect(() => verifySignedNitroManifest(signedTestPin(uppercaseRaw))).toThrow(/image_sha256/);

  const pcrs = { ...(parsed.pcrs as Record<string, string>) };
  pcrs["0"] = "ab".repeat(47);
  const shortPcrRaw = `${JSON.stringify({ ...parsed, pcrs }, null, 2)}\n`;
  expect(() => verifySignedNitroManifest(signedTestPin(shortPcrRaw))).toThrow(/PCR/);

  const missingBindingRaw = `${JSON.stringify(
    {
      version: parsed.version,
      measurement: parsed.measurement,
      placeholder: parsed.placeholder,
      source_revision: parsed.source_revision,
      image_sha256: parsed.image_sha256,
      pcrs: parsed.pcrs
    },
    null,
    2
  )}\n`;
  expect(() => verifySignedNitroManifest(signedTestPin(missingBindingRaw))).toThrow(
    /oci_image_digest/
  );
});

test("nitro attestation verifies only with a valid signed pin before trusting the document", async () => {
  const fixtureSignedRaw = `${JSON.stringify(
    {
      version: 1,
      measurement: "nitro-test-fixture",
      placeholder: false,
      ...RELEASE_BINDINGS,
      pcrs: { "0": fixtureMeta.pcr0, "1": fixtureMeta.pcr1, "2": fixtureMeta.pcr2 }
    },
    null,
    2
  )}\n`;
  // The fixed COSE fixture nonce is a 36-byte UUID while /attestation requests
  // carry a 32-byte nonce. A valid signed pin passes manifest policy and reaches
  // the document nonce check instead of failing on the manifest.
  const expectedNonce = new Uint8Array(32).fill(2);
  const releasePolicy = {
    origin: "https://core.example",
    sequence: "1",
    policy_sha256: "00".repeat(32),
    release: {
      origin: "https://core.example",
      sequence: "1",
      release_id: "core-test",
      key_id: "core-test-key",
      root_id: "release-root-dev-2026-01",
      policy_sha256: "00".repeat(32)
    },
    entries: []
  };
  await expect(
    verifyAttestationResponseWithTestPin(
      nitroResponse(),
      {
        expectedNonce,
        nowMs: fixtureMeta.timestamp_ms,
        releasePolicy
      },
      signedTestPin(fixtureSignedRaw)
    )
  ).rejects.toThrow(/nonce/);

  await expect(
    verifyAttestationResponse(nitroResponse(), {
      expectedNonce,
      nowMs: fixtureMeta.timestamp_ms,
      releasePolicy,
      nitroManifest: JSON.parse(fixtureSignedRaw)
    })
  ).rejects.toThrow(/unsigned nitroManifest/);

  await expect(
    verifyAttestationResponse(nitroResponse(), {
      expectedNonce,
      nowMs: fixtureMeta.timestamp_ms,
      releasePolicy
    })
  ).rejects.toThrow(/nonce/);
});

test("test-only pin injection hook stays disabled without the explicit test flag", async () => {
  const previous = process.env.COTTAGE_ATTESTATION_TEST_PIN;
  delete process.env.COTTAGE_ATTESTATION_TEST_PIN;
  try {
    await expect(
      verifyAttestationResponseWithTestPin("{}", { expectedNonce: new Uint8Array(32) }, testPin)
    ).rejects.toBeInstanceOf(ConfigurationError);
  } finally {
    if (previous !== undefined) process.env.COTTAGE_ATTESTATION_TEST_PIN = previous;
  }
});
