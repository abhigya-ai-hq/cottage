import { expect, test } from "bun:test";
import { gcm } from "@noble/ciphers/aes.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import {
  base64Encode,
  base64urlDecode,
  base64urlEncode,
  bytesToArrayBuffer,
  concatBytes,
  u32be,
  utf8
} from "./bytes";
import { CoreProxyClient, connectCoreProxy, type CoreProxyConnection } from "./client";
import { DEV_MEASUREMENT } from "./attestation";
import {
  AttestationError,
  ConfigurationError,
  PayloadTooLargeError,
  ProtocolError,
  SealedCoreError
} from "./errors";
import { DigestPinError } from "../trustPin";
import {
  ChatFailure,
  fetchM1Models,
  sendM1Chat,
  streamM1Chat,
  type AttestedClient,
  type M1Connection
} from "../inference";
import type { VerificationReport } from "./types";

// Independent HPKE reference for the mock server, written directly from RFC
// 9180 with WebCrypto HMAC rather than the client's HPKE helpers. If the
// client's LabeledExtract or key schedule is wrong, the server cannot open its
// request and the test fails instead of agreeing with the same bug.
const REF_KEM_SUITE = concatBytes(utf8("KEM"), new Uint8Array([0x00, 0x20]));
const REF_HPKE_SUITE = concatBytes(
  utf8("HPKE"),
  new Uint8Array([0x00, 0x20, 0x00, 0x01, 0x00, 0x02])
);
const REF_HPKE_INFO = utf8("confide/core/v1");

async function refHmac(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const rawKey = key.byteLength === 0 ? new Uint8Array(32) : key;
  const imported = await crypto.subtle.importKey(
    "raw",
    bytesToArrayBuffer(rawKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, bytesToArrayBuffer(message)));
}

async function refExpand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  let output: Uint8Array = new Uint8Array(0);
  let block: Uint8Array = new Uint8Array(0);
  for (let counter = 1; output.byteLength < length; counter += 1) {
    block = await refHmac(prk, concatBytes(block, info, new Uint8Array([counter])));
    output = concatBytes(output, block);
  }
  return output.slice(0, length);
}

async function refLabeledExtract(
  suite: Uint8Array,
  salt: Uint8Array,
  label: string,
  ikm: Uint8Array
): Promise<Uint8Array> {
  const labeledIkm = concatBytes(utf8("HPKE-v1"), suite, utf8(label), ikm);
  return refHmac(salt, labeledIkm);
}

async function refLabeledExpand(
  suite: Uint8Array,
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number
): Promise<Uint8Array> {
  const labeledInfo = concatBytes(
    new Uint8Array([length >> 8, length & 0xff]),
    utf8("HPKE-v1"),
    suite,
    utf8(label),
    info
  );
  return refExpand(prk, labeledInfo, length);
}

async function refSetupBaseR(recipientSecret: Uint8Array, enc: Uint8Array) {
  const recipientPublic = x25519.getPublicKey(recipientSecret);
  const dh = x25519.getSharedSecret(recipientSecret, enc);
  const eaePrk = await refLabeledExtract(REF_KEM_SUITE, new Uint8Array(0), "eae_prk", dh);
  const sharedSecret = await refLabeledExpand(
    REF_KEM_SUITE,
    eaePrk,
    "shared_secret",
    concatBytes(enc, recipientPublic),
    32
  );
  const pskIdHash = await refLabeledExtract(
    REF_HPKE_SUITE,
    new Uint8Array(0),
    "psk_id_hash",
    new Uint8Array(0)
  );
  const infoHash = await refLabeledExtract(
    REF_HPKE_SUITE,
    new Uint8Array(0),
    "info_hash",
    REF_HPKE_INFO
  );
  const keyScheduleContext = concatBytes(new Uint8Array([0x00]), pskIdHash, infoHash);
  const secret = await refLabeledExtract(REF_HPKE_SUITE, sharedSecret, "secret", new Uint8Array(0));
  const exporterSecret = await refLabeledExpand(
    REF_HPKE_SUITE,
    secret,
    "exp",
    keyScheduleContext,
    32
  );
  return { sharedSecret, exporterSecret };
}

async function refExport(exporterSecret: Uint8Array, label: Uint8Array, length: number) {
  return refLabeledExpand(REF_HPKE_SUITE, exporterSecret, "sec", label, length);
}

async function refDeriveKeys(sessionSecret: Uint8Array, sessionId: Uint8Array) {
  const c2sKey = await refExpand(
    await refHmac(sessionId, sessionSecret),
    utf8("confide/core/v1/c2s"),
    32
  );
  const s2cKey = await refExpand(
    await refHmac(sessionId, sessionSecret),
    utf8("confide/core/v1/s2c"),
    32
  );
  return { c2sKey, s2cKey };
}

function refRequestAad(sessionId: Uint8Array): Uint8Array {
  return concatBytes(sessionId, utf8("req"));
}

function refResponseAad(sessionId: Uint8Array, sequence: number): Uint8Array {
  const seq = new Uint8Array(8);
  new DataView(seq.buffer).setBigUint64(0, BigInt(sequence), false);
  return concatBytes(sessionId, utf8("res"), seq);
}

type Envelope = {
  readonly version: number;
  readonly request_id: string;
  readonly issued_at: number;
  readonly token: string;
  readonly route: string;
  readonly body: unknown;
};

type CapturedRequest = {
  readonly url: string;
  readonly headers: Headers;
  readonly envelope: Envelope;
  readonly rawPlaintext: string;
  readonly bodyText: string;
};

type Reply = {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array | readonly Uint8Array[];
  readonly sealedError?: {
    readonly code: string;
    readonly status: number;
    readonly message?: string;
  };
  /** Override the AAD sequence for each frame; used to test wrong-sequence rejection. */
  readonly frameSeqs?: readonly number[];
  /** Flips one byte in the encrypted frame at this index. */
  readonly tamperFrameIndex?: number;
  /** Drops this many bytes from the end of the wire. */
  readonly truncateWireBytes?: number;
  readonly wireChunkSize?: number;
  /** Raw wire bytes for malformed framing tests; bypasses encryption. */
  readonly rawWire?: Uint8Array;
  /** Raw plaintext frames for malformed head decoding tests. */
  readonly rawPlaintexts?: readonly Uint8Array[];
  /** Called when the client cancels an open response stream. */
  readonly onCancel?: () => void;
};

const TOKEN = `${base64urlEncode(
  utf8(JSON.stringify({ sub: "user-1", exp: 4102444800, scope: "chat" }))
)}.c2lnbmF0dXJl`;
const SECOND_TOKEN = `${base64urlEncode(
  utf8(JSON.stringify({ sub: "user-1", exp: 4102444800, scope: "chat" }))
)}.dG9rZW4y`;

function wireResponse(reply: Reply, bytes: Uint8Array): Response {
  if (reply.rawWire !== undefined) {
    return new Response(reply.rawWire as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "application/x-confide-frames" }
    });
  }
  const wire =
    reply.truncateWireBytes !== undefined && reply.truncateWireBytes > 0
      ? bytes.subarray(0, bytes.byteLength - reply.truncateWireBytes)
      : bytes;
  if (reply.onCancel !== undefined) {
    const onCancel = reply.onCancel;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(wire);
        },
        cancel() {
          onCancel();
        }
      }),
      { status: 200, headers: { "content-type": "application/x-confide-frames" } }
    );
  }
  const chunkSize = reply.wireChunkSize;
  if (chunkSize === undefined) {
    return new Response(wire as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "application/x-confide-frames" }
    });
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < wire.byteLength; offset += chunkSize) {
        controller.enqueue(wire.slice(offset, offset + chunkSize));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/x-confide-frames" }
  });
}

function makeServer(
  handler: (request: CapturedRequest, index: number) => Reply | Promise<Reply>,
  options: {
    readonly attestationOverride?: (nonce: string, sessionPublicKey: string) => unknown;
  } = {}
) {
  const rootSeed = new Uint8Array(32).fill(0x42);
  const rootPublicKey = ed25519.getPublicKey(rootSeed);
  const serverSecret = x25519.utils.randomSecretKey();
  const serverPublicKey = x25519.getPublicKey(serverSecret);
  const sessionId = new Uint8Array(16).fill(0x11);
  const attestations: Array<{ readonly nonce: string; readonly url: string }> = [];
  const requests: CapturedRequest[] = [];

  function attestationResponse(nonce: string): Response {
    if (options.attestationOverride) {
      return new Response(
        JSON.stringify(options.attestationOverride(nonce, base64urlEncode(serverPublicKey))),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({
      version: 1,
      mode: "dev",
      nonce,
      session_id: base64urlEncode(sessionId),
      session_public_key: base64urlEncode(serverPublicKey),
      measurement: DEV_MEASUREMENT,
      issued_at: nowSec,
      expires_at: nowSec + 300
    });
    const payloadBytes = utf8(payload);
    const signature = ed25519.sign(payloadBytes, rootSeed);
    const document = base64Encode(
      utf8(
        JSON.stringify({ payload: base64Encode(payloadBytes), signature: base64Encode(signature) })
      )
    );
    return new Response(
      JSON.stringify({
        version: 1,
        mode: "dev",
        session_id: base64urlEncode(sessionId),
        session_public_key: base64urlEncode(serverPublicKey),
        attestation_document: document,
        expires_at: nowSec + 300
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  function encryptFrames(
    sessionKey: Uint8Array,
    plaintexts: readonly Uint8Array[],
    seqs: readonly number[] | undefined,
    tamperIndex: number | undefined
  ): Uint8Array {
    const frames: Uint8Array[] = [];
    plaintexts.forEach((plaintext, index) => {
      const nonce = new Uint8Array(12);
      nonce[0] = index + 1;
      nonce[11] = plaintexts.length;
      const sequence = seqs?.[index] ?? index;
      const ciphertext = gcm(sessionKey, nonce, refResponseAad(sessionId, sequence)).encrypt(
        plaintext
      );
      if (tamperIndex === index) ciphertext[0] = (ciphertext[0] ?? 0) ^ 0x01;
      const body = concatBytes(nonce, ciphertext);
      frames.push(u32be(body.byteLength), body);
    });
    return concatBytes(...frames);
  }

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    );
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.pathname.endsWith("/attestation")) {
      const nonce = url.searchParams.get("nonce") ?? "";
      attestations.push({ nonce, url: url.toString() });
      return attestationResponse(nonce);
    }
    if (method !== "POST") throw new Error(`unexpected method ${method}`);
    const headers = new Headers(init?.headers);
    const sessionClaim = headers.get("x-confide-session") ?? "";
    if (base64urlEncode(sessionId) !== sessionClaim) throw new Error("bad session header");
    const enc = base64urlDecode(headers.get("x-confide-enc") ?? "");
    if (enc === null || enc.byteLength !== 32) throw new Error("bad enc header");
    const receiver = await refSetupBaseR(serverSecret, enc);
    const sessionSecret = await refExport(receiver.exporterSecret, utf8("confide/core/v1"), 32);
    const { c2sKey, s2cKey } = await refDeriveKeys(sessionSecret, sessionId);
    const requestBody = new Uint8Array(init?.body as Uint8Array);
    const plaintext = gcm(c2sKey, new Uint8Array(12), refRequestAad(sessionId)).decrypt(
      requestBody
    );
    const rawPlaintext = new TextDecoder().decode(plaintext);
    const envelope = JSON.parse(rawPlaintext) as Envelope;
    const bodyIndex = rawPlaintext.indexOf('"body":');
    const bodyText = rawPlaintext.slice(bodyIndex + '"body":'.length, -1);
    const captured: CapturedRequest = {
      url: url.toString(),
      headers,
      envelope,
      rawPlaintext,
      bodyText
    };
    requests.push(captured);
    const reply = await handler(captured, requests.length - 1);
    if (reply.rawWire !== undefined) return wireResponse(reply, new Uint8Array(0));
    const plaintexts: Uint8Array[] = [];
    if (reply.rawPlaintexts !== undefined) {
      for (const part of reply.rawPlaintexts) plaintexts.push(part);
    } else if (reply.sealedError) {
      plaintexts.push(
        utf8(
          JSON.stringify({
            version: 1,
            error: {
              code: reply.sealedError.code,
              message: reply.sealedError.message ?? "generic error",
              status: reply.sealedError.status
            }
          })
        )
      );
    } else {
      plaintexts.push(
        utf8(
          JSON.stringify({
            version: 1,
            status: reply.status ?? 200,
            headers: reply.headers ?? {}
          })
        )
      );
      const parts =
        reply.body === undefined
          ? []
          : typeof (reply.body as Uint8Array).byteLength === "number"
            ? [reply.body as Uint8Array]
            : (reply.body as readonly Uint8Array[]);
      for (const part of parts) plaintexts.push(part);
    }
    const wire = encryptFrames(s2cKey, plaintexts, reply.frameSeqs, reply.tamperFrameIndex);
    return wireResponse(reply, wire);
  }) as unknown as typeof globalThis.fetch;

  return {
    fetchImpl,
    rootPublicKey,
    devRoot: base64urlEncode(rootPublicKey),
    sessionId,
    serverPublicKey,
    attestations,
    requests,
    client(
      extra: {
        readonly proxyUrl?: string;
        readonly assertDigest?: Parameters<typeof connectCoreProxy>[0]["assertDigest"];
      } = {}
    ) {
      return new CoreProxyClient({
        proxyUrl: extra.proxyUrl ?? "https://core.example.test/",
        devRoot: base64urlEncode(rootPublicKey),
        fetchImpl,
        ...(extra.assertDigest ? { assertDigest: extra.assertDigest } : {})
      });
    }
  };
}

function okJson(value: unknown, wireChunkSize?: number): Reply {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: utf8(JSON.stringify(value)),
    ...(wireChunkSize ? { wireChunkSize } : {})
  };
}

test("sendM1Chat seals the exact body and reads a non-streaming reply", async () => {
  const server = makeServer(() =>
    okJson({ model: "gpt-oss-120b", choices: [{ message: { content: "ZEBRAFISH" } }] }, 7)
  );
  const client = server.client();
  const connection: M1Connection = {
    client,
    host: client.host,
    baseURL: client.baseURL,
    proxyUrl: client.proxyUrl,
    report: await client.ensureVerified()
  };
  const cacheSecret = "0123456789abcdef".repeat(4);
  const reply = await sendM1Chat(
    connection.client,
    [{ role: "user", content: "hello" }],
    "gpt-oss-120b",
    async () => TOKEN,
    cacheSecret
  );

  expect(reply).toEqual({ text: "ZEBRAFISH", model: "gpt-oss-120b" });
  expect(server.requests).toHaveLength(1);
  const request = server.requests[0]!;
  expect(request.url).toBe("https://core.example.test/v1/chat/completions");
  expect(request.envelope.version).toBe(1);
  expect(request.envelope.route).toBe("chat");
  expect(request.envelope.token).toBe(TOKEN);
  expect(request.envelope.request_id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(request.bodyText).toBe(
    JSON.stringify({
      model: "gpt-oss-120b",
      messages: [{ role: "user", content: "hello" }],
      max_tokens: 8192,
      user_cache_secret: cacheSecret
    })
  );
  expect(request.headers.get("content-type")).toBe("application/x-confide-envelope");
  expect(request.headers.get("authorization")).toBeNull();
  expect(request.headers.get("x-tinfoil-model")).toBeNull();
  expect(request.headers.get("x-tinfoil-enclave-url")).toBeNull();
});

test("streamM1Chat streams SSE across frame and network chunk boundaries", async () => {
  const sse =
    'data: {"model":"gpt-oss-120b","choices":[{"delta":{"content":"Hel"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"!"}}]}\n\n' +
    "data: [DONE]\n\n";
  const bytes = utf8(sse);
  const parts = [bytes.slice(0, 7), bytes.slice(7, 31), bytes.slice(31, 34), bytes.slice(34)];
  const server = makeServer(() => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: parts,
    wireChunkSize: 3
  }));
  const client = server.client();
  const deltas: string[] = [];
  const reply = await streamM1Chat(client, [{ role: "user", content: "hello" }], "gpt-oss-120b", {
    getToken: async () => TOKEN,
    onDelta: (delta) => deltas.push(delta)
  });

  expect(reply).toEqual({ text: "Hello!", model: "gpt-oss-120b" });
  expect(deltas).toEqual(["Hel", "lo", "!"]);
  expect(server.requests).toHaveLength(1);
  expect(server.requests[0]!.url).toBe("https://core.example.test/v1/chat/completions");
  expect(server.requests[0]!.bodyText).toContain('"stream":true');
  expect(server.requests[0]!.bodyText).toContain('"model":"gpt-oss-120b"');
});

test("fetchM1Models sends a sealed POST /v1/models and parses the rich catalog", async () => {
  const server = makeServer(() =>
    okJson(
      {
        object: "list",
        data: [
          {
            id: "gpt-oss-120b",
            name: "GPT-OSS 120B",
            type: "chat",
            context_window: 131_072,
            reasoning: true,
            supported_efforts: ["none", "low", "medium", "high"],
            endpoints: ["/v1/chat/completions"]
          },
          { id: "nomic-embed-text", type: "embedding" }
        ]
      },
      11
    )
  );
  const client = server.client();
  const models = await fetchM1Models(client, async () => TOKEN);

  expect(models.map((model) => model.id)).toEqual(["gpt-oss-120b"]);
  expect(models[0]?.contextWindow).toBe(131_072);
  expect(server.requests).toHaveLength(1);
  const request = server.requests[0]!;
  expect(request.url).toBe("https://core.example.test/v1/models");
  expect(request.envelope.route).toBe("models");
  expect(request.bodyText).toBe("{}");
  expect(request.envelope.token).toBe(TOKEN);
});

test("every sealed request fetches a fresh attestation and a fresh HPKE session", async () => {
  const server = makeServer(() => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: utf8("ok")
  }));
  const client = server.client({ proxyUrl: "https://core.example.test/mount/core/" });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await client.fetch(
      "https://core.example.test/mount/core/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: '{"model":"m"}'
      }
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  }
  expect(server.attestations).toHaveLength(2);
  expect(server.attestations[0]!.url).toContain("/mount/core/attestation?nonce=");
  expect(server.attestations[0]!.nonce).not.toBe(server.attestations[1]!.nonce);
  expect(server.requests).toHaveLength(2);
  expect(server.requests[0]!.url).toBe("https://core.example.test/mount/core/v1/chat/completions");
  expect(server.requests[0]!.headers.get("x-confide-enc")).not.toBe(
    server.requests[1]!.headers.get("x-confide-enc")
  );
  expect(server.requests[0]!.envelope.request_id).not.toBe(server.requests[1]!.envelope.request_id);
});

test("large binary bodies pass through frames intact even when one chunk holds many frames", async () => {
  const bytes = new Uint8Array(90_000);
  for (let i = 0; i < bytes.byteLength; i += 1) bytes[i] = i % 256;
  const first = bytes.slice(0, 40_000);
  const second = bytes.slice(40_000);
  const server = makeServer(() => ({
    status: 200,
    headers: { "content-type": "application/octet-stream" },
    body: [first, second]
  }));
  const response = await server.client().fetch("https://core.example.test/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: "{}"
  });
  const got = new Uint8Array(await response.arrayBuffer());
  expect(got).toEqual(bytes);
});

test("the client enforces the core's body and sealed-envelope limits before any network call", async () => {
  const MAX_BODY_BYTES = 4 * 1024 * 1024 - 4096;
  const maxBody = `{"x":"${"a".repeat(MAX_BODY_BYTES - 8)}"}`;
  expect(new TextEncoder().encode(maxBody).byteLength).toBe(MAX_BODY_BYTES);

  const server = makeServer(() => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: utf8("ok")
  }));
  const client = server.client();
  const valid = await client.fetch("https://core.example.test/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: maxBody
  });
  expect(await valid.text()).toBe("ok");
  expect(server.requests).toHaveLength(1);
  expect(utf8(server.requests[0]!.bodyText).byteLength).toBe(MAX_BODY_BYTES);
  expect(server.attestations).toHaveLength(1);

  // A maximum body plus the largest allowed token overflows the core's 4 MiB
  // sealed-envelope limit even though both fields individually fit.
  const beforeRequests = server.requests.length;
  const beforeAttestations = server.attestations.length;
  const oversizedToken = "a".repeat(4096);
  await expect(
    client.fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${oversizedToken}` },
      body: maxBody
    })
  ).rejects.toBeInstanceOf(PayloadTooLargeError);
  expect(server.requests).toHaveLength(beforeRequests);
  expect(server.attestations).toHaveLength(beforeAttestations);

  // The body limit is checked before the envelope is built or any network call.
  const overBody = `{"x":"${"a".repeat(MAX_BODY_BYTES - 7)}"}`;
  expect(utf8(overBody).byteLength).toBe(MAX_BODY_BYTES + 1);
  await expect(
    client.fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: overBody
    })
  ).rejects.toBeInstanceOf(PayloadTooLargeError);
  expect(server.requests).toHaveLength(beforeRequests);
  expect(server.attestations).toHaveLength(beforeAttestations);
});

test("a locally rejected payload maps to the http 413 chat failure", async () => {
  const verifiedAt = new Date().toISOString();
  const report = {
    metadata: { verifiedAt, host: "core.example.test" },
    toJSON: () => ({
      schema_version: 1,
      steps: [],
      metadata: { verified_at: verifiedAt, host: "core.example.test" }
    })
  } as unknown as VerificationReport;
  const fake: AttestedClient = {
    baseURL: "https://core.example.test/",
    ensureVerified: async () => report,
    fetch: async () => {
      throw new PayloadTooLargeError("sealed request envelope exceeds the core's 4 MiB limit");
    }
  };
  const error = await streamM1Chat(fake, [{ role: "user", content: "x" }], "m", {
    getToken: async () => TOKEN
  }).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "http", status: 413 });
});

test("response heads and sealed errors reject statuses below 200 as ProtocolError", async () => {
  for (const status of [101, 199]) {
    const headServer = makeServer(() => ({
      rawPlaintexts: [utf8(JSON.stringify({ version: 1, status, headers: {} }))]
    }));
    const headError = await headServer
      .client()
      .fetch("https://core.example.test/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: "{}"
      })
      .catch((value: unknown) => value);
    expect(headError).toBeInstanceOf(ProtocolError);
    expect(headError).not.toBeInstanceOf(RangeError);

    const sealedServer = makeServer(() => ({
      sealedError: { code: "bad_request", status, message: "generic" }
    }));
    const sealedError = await sealedServer
      .client()
      .fetch("https://core.example.test/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: "{}"
      })
      .catch((value: unknown) => value);
    expect(sealedError).toBeInstanceOf(ProtocolError);
    expect(sealedError).not.toBeInstanceOf(RangeError);
  }
});

test("valid error statuses from 400 through 503 are accepted", async () => {
  for (const status of [400, 401, 402, 409, 413, 429, 500, 502, 503]) {
    const server = makeServer(() => ({
      status,
      headers: { "content-type": "text/plain" },
      body: utf8(`status ${status}`)
    }));
    const response = await server.client().fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(`status ${status}`);
  }
});

test("malformed response head frames fail as ProtocolError and cancel the reader", async () => {
  let utf8Cancelled = false;
  const utf8Server = makeServer(() => ({
    rawPlaintexts: [new Uint8Array([0xff, 0xfe, 0xfd])],
    onCancel: () => {
      utf8Cancelled = true;
    }
  }));
  await expect(
    utf8Server.client().fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toBeInstanceOf(ProtocolError);
  expect(utf8Cancelled).toBe(true);

  let parseCancelled = false;
  const parseServer = makeServer(() => ({
    rawPlaintexts: [utf8('{"version":1,"status":"not-a-number"}')],
    onCancel: () => {
      parseCancelled = true;
    }
  }));
  await expect(
    parseServer.client().fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toBeInstanceOf(ProtocolError);
  expect(parseCancelled).toBe(true);
});

test("the envelope embeds the exact body bytes, trimming only trailing whitespace", async () => {
  const server = makeServer(() => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: utf8("ok")
  }));
  const client = server.client();
  const body = '{"model": "m", "messages": [{ "role":"user", "content":"hi" }]}\n \t\r\n';
  const response = await client.fetch("https://core.example.test/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
    body
  });
  expect(await response.text()).toBe("ok");
  expect(server.requests[0]!.bodyText).toBe(
    '{"model": "m", "messages": [{ "role":"user", "content":"hi" }]}'
  );
});

test("a 401 re-mints once and retries the identical request body", async () => {
  const server = makeServer((_request, index) => {
    if (index === 0) {
      return { sealedError: { code: "unauthorized", status: 401 } };
    }
    return {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: utf8(
        'data: {"model":"gpt-oss-120b","choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
      )
    };
  });
  const client = server.client();
  const mints: boolean[] = [];
  let count = 0;
  const reply = await streamM1Chat(client, [{ role: "user", content: "hello" }], "gpt-oss-120b", {
    getToken: async (force = false) => {
      mints.push(force);
      count += 1;
      return force ? SECOND_TOKEN : TOKEN;
    }
  });

  expect(reply.text).toBe("ok");
  expect(mints).toEqual([false, true]);
  expect(server.requests).toHaveLength(2);
  expect(server.requests[0]!.envelope.token).toBe(TOKEN);
  expect(server.requests[1]!.envelope.token).toBe(SECOND_TOKEN);
  expect(server.requests[0]!.bodyText).toBe(server.requests[1]!.bodyText);
  expect(count).toBe(2);
});

test("a 429 response passes Retry-After through and maps to busy", async () => {
  const server = makeServer(() => ({
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": "7",
      "x-tinfoil-usage-metrics": "in=1"
    },
    body: utf8('{"error":"busy"}')
  }));
  const client = server.client();
  const response = await client.fetch("https://core.example.test/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: '{"model":"m"}'
  });
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("7");
  expect(response.headers.get("x-tinfoil-usage-metrics")).toBe("in=1");
  expect(await response.text()).toBe('{"error":"busy"}');

  let caught: unknown;
  try {
    await streamM1Chat(client, [{ role: "user", content: "hello" }], "m", {
      getToken: async () => TOKEN
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ChatFailure);
  expect(caught).toMatchObject({ category: "busy", status: 429 });
});

test("sealed errors map into the existing ChatFailure categories", async () => {
  const cases: Array<{
    readonly code: string;
    readonly status: number;
    readonly category: string;
  }> = [
    { code: "overloaded", status: 503, category: "auth_unavailable" },
    { code: "payload_too_large", status: 413, category: "http" },
    { code: "upstream_unavailable", status: 502, category: "http" },
    { code: "internal", status: 500, category: "http" },
    { code: "bad_request", status: 400, category: "http" },
    { code: "replayed", status: 409, category: "http" },
    { code: "stale_request", status: 400, category: "http" },
    { code: "entitlement_required", status: 402, category: "entitlement" },
    { code: "usage_denied", status: 402, category: "usage" },
    { code: "usage_sink_unavailable", status: 503, category: "busy" }
  ];
  for (const item of cases) {
    const server = makeServer(() => ({
      sealedError: { code: item.code, status: item.status, message: "generic" }
    }));
    const client = server.client();
    const error = await streamM1Chat(client, [{ role: "user", content: "x" }], "m", {
      getToken: async () => TOKEN
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ChatFailure);
    expect(error).toMatchObject({ category: item.category, status: item.status });
  }

  const unauthorized = makeServer(() => ({
    sealedError: { code: "unauthorized", status: 401 }
  }));
  const error = await fetchM1Models(unauthorized.client(), async () => TOKEN).catch(
    (value: unknown) => value
  );
  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "unauthenticated", status: 401 });
  expect(unauthorized.requests).toHaveLength(2);
});

test("sealed usage errors keep their code and map apart from auth and entitlement", async () => {
  const cases: Array<{
    readonly code: string;
    readonly status: number;
    readonly category: string;
    readonly message: string;
  }> = [
    { code: "usage_denied", status: 402, category: "usage", message: "usage is not allowed" },
    {
      code: "entitlement_required",
      status: 402,
      category: "entitlement",
      message: "the account is not entitled"
    },
    {
      code: "usage_sink_unavailable",
      status: 503,
      category: "busy",
      message: "the service is temporarily unavailable"
    }
  ];
  for (const item of cases) {
    const server = makeServer(() => ({
      sealedError: { code: item.code, status: item.status, message: "secret budget detail" }
    }));
    const client = server.client();
    const direct = await client
      .fetch("https://core.example.test/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: "{}"
      })
      .catch((value: unknown) => value);
    expect(direct).toBeInstanceOf(SealedCoreError);
    expect(direct).toMatchObject({ code: item.code, status: item.status });

    for (const call of [
      () =>
        streamM1Chat(client, [{ role: "user", content: "x" }], "m", {
          getToken: async () => TOKEN
        }),
      () => sendM1Chat(client, [{ role: "user", content: "x" }], "m", async () => TOKEN),
      () => fetchM1Models(client, async () => TOKEN)
    ]) {
      server.requests.length = 0;
      const error = await call().catch((value: unknown) => value);
      expect(error).toBeInstanceOf(ChatFailure);
      expect(error).toMatchObject({
        category: item.category,
        status: item.status,
        code: item.code,
        message: item.message
      });
      expect(JSON.stringify(error)).not.toContain("secret budget detail");
      expect((error as Error).message).not.toContain("secret budget detail");
    }
  }

  const authServer = makeServer(() => ({
    sealedError: { code: "unauthorized", status: 401, message: "sign in" }
  }));
  const auth = await fetchM1Models(authServer.client(), async () => TOKEN).catch(
    (value: unknown) => value
  );
  expect(auth).toBeInstanceOf(ChatFailure);
  expect(auth).toMatchObject({ category: "unauthenticated", status: 401, code: "unauthorized" });
});

test("malformed, oversized, truncated, and wrong-sequence frames fail closed", async () => {
  const oversized = makeServer(() => ({ rawWire: concatBytes(u32be(65549), new Uint8Array(8)) }));
  await expect(
    oversized.client().fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toBeInstanceOf(ProtocolError);

  const truncatedHead = makeServer(() => ({
    rawWire: concatBytes(u32be(100), new Uint8Array(20))
  }));
  await expect(
    truncatedHead.client().fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toThrow(/truncated/);

  const unauthenticatedHead = makeServer(() => ({
    rawWire: concatBytes(u32be(28), new Uint8Array(28))
  }));
  await expect(
    unauthenticatedHead.client().fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toThrow(/head frame/);

  const wrongSequence = makeServer(() => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: [utf8("hello")],
    frameSeqs: [0, 5]
  }));
  const wrongResponse = await wrongSequence
    .client()
    .fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    });
  await expect(wrongResponse.text()).rejects.toThrow(/authenticate/);

  const truncatedBody = makeServer(() => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: [utf8("hello")],
    truncateWireBytes: 5
  }));
  const truncatedResponse = await truncatedBody
    .client()
    .fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    });
  await expect(truncatedResponse.text()).rejects.toThrow(/truncated/);

  const disallowedHeader = makeServer(() => ({
    status: 200,
    headers: { "x-not-allowed": "1" },
    body: utf8("x")
  }));
  await expect(
    disallowedHeader.client().fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toThrow(/allowlist/);
});

test("attestation is verified per request and dev mode fails closed without a root", async () => {
  const server = makeServer(() => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: utf8("ok")
  }));
  const client = new CoreProxyClient({
    proxyUrl: "https://core.example.test/",
    devRoot: undefined,
    fetchImpl: server.fetchImpl
  });
  await expect(
    client.fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toBeInstanceOf(ConfigurationError);
  expect(server.requests).toHaveLength(0);

  const connection = await connectCoreProxy({
    proxyUrl: "https://core.example.test/",
    devRoot: server.devRoot,
    fetchImpl: server.fetchImpl
  });
  expect(connection.report.metadata.host).toBe("core.example.test");
  expect(connection.report.toJSON().verified_facts?.code_digest).toMatch(/^[0-9a-f]{64}$/);
});

test("off mode attestation is rejected for browser clients", async () => {
  const server = makeServer(() => okJson({}), {
    attestationOverride: (_nonce, sessionPublicKey) => ({
      version: 1,
      mode: "off",
      session_id: base64urlEncode(new Uint8Array(16).fill(1)),
      session_public_key: sessionPublicKey,
      attestation_document: base64Encode(utf8("{}")),
      expires_at: Math.floor(Date.now() / 1000) + 300
    })
  });
  const client = server.client();
  await expect(client.ensureVerified()).rejects.toBeInstanceOf(AttestationError);
});

test("the transport applies the digest pin before sealing and update the connection report", async () => {
  const server = makeServer(() => okJson({}));
  const digest = "ab".repeat(32);
  const rejecting = server.client({
    assertDigest: () => ({ ok: false, trust: "changed", previousDigest: digest })
  });
  await expect(
    rejecting.fetch("https://core.example.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    })
  ).rejects.toBeInstanceOf(DigestPinError);
  expect(server.requests).toHaveLength(0);

  const accepting = await connectCoreProxy({
    proxyUrl: "https://core.example.test/",
    devRoot: server.devRoot,
    fetchImpl: server.fetchImpl
  });
  expect(accepting.report.metadata.host).toBe("core.example.test");
  expect(accepting.client.currentVerification()).toBeDefined();
});

test("core proxy report satisfies the existing verification summary", async () => {
  const { summarizeVerificationReport } = await import("../attestation");
  const server = makeServer(() => okJson({}));
  const connection: CoreProxyConnection = await connectCoreProxy({
    proxyUrl: "https://core.example.test/",
    devRoot: server.devRoot,
    fetchImpl: server.fetchImpl
  });
  const summary = summarizeVerificationReport(connection.report.toJSON(), new Date());
  expect(summary.verified).toBe(true);
  expect(summary.codeDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(summary.enclaveMeasurement?.platform).toBe("Dev attestation");
});
