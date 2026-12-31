import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519";
import {
  createDevPassSource,
  createHttpPassSource,
  PassSourceError,
  relayPassMessage,
  type PassMintRequest
} from "./passSource";
import { base64UrlDecode, base64UrlEncode, identityFrom } from "./relayAuth";
import { deriveRelayAuthKey } from "./accountSecret";
import { MnemonicFromString, createAppOwner, mnemonicToOwnerSecret } from "@evolu/common";

interface Vectors {
  readonly mnemonic: string;
  readonly ownerId: string;
  readonly quotaId: string;
  readonly writeKey: string;
  readonly ownerAuthPub: string;
  readonly ownerAuthKeyHash: string;
  readonly writeKeyHash: string;
  readonly passBytes: string;
  readonly passSignature: unknown;
}

const raw = readFileSync(new URL("./fixtures/relayPassVectors.json", import.meta.url), "utf8");
const vectors = JSON.parse(raw) as Vectors;
const parsedMnemonic = MnemonicFromString.fromUnknown(vectors.mnemonic);
if (!parsedMnemonic.ok) throw new Error("invalid test mnemonic");
const accountSecret = mnemonicToOwnerSecret(parsedMnemonic.value);
const appOwner = createAppOwner(accountSecret);
const identity = identityFrom(appOwner, accountSecret);
const nonce = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const signStub = () => new Uint8Array(64).fill(9);
const request: PassMintRequest = {
  ownerId: identity.ownerId,
  ownerAuthPub: vectors.ownerAuthPub,
  ownerAuthKeyHash: vectors.ownerAuthKeyHash,
  writeKeyHash: vectors.writeKeyHash,
  sign: signStub
};
const json = { ...JSON.parse(raw), passSignature: "A".repeat(86) };
const mintResponse = {
  pass: vectors.passBytes,
  passSignature: "A".repeat(86),
  kid: "cottage-auth",
  quotaId: vectors.quotaId,
  quotaBytes: 1048576,
  notAfter: 1760003600
};

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function sequence(responses: Array<() => Response>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected request");
    return next();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

test("the dev source returns the issuer's exact pass bytes and signature", async () => {
  const source = createDevPassSource({ rawJson: JSON.stringify(json), dev: true });
  const pass = await source.mint(request);
  expect(pass.pass).toBe(vectors.passBytes);
  expect(pass.passSignature).toBe(json.passSignature);
});

test("the dev source refuses a pass issued for another owner or auth key", async () => {
  const source = createDevPassSource({ rawJson: JSON.stringify(json), dev: true });
  await expect(source.mint({ ...request, ownerId: "other-owner" })).rejects.toMatchObject({
    code: "invalid"
  });
  await expect(source.mint({ ...request, ownerAuthKeyHash: "A".repeat(43) })).rejects.toMatchObject(
    { code: "invalid" }
  );
});

test("the dev source is disabled outside a development build", async () => {
  const source = createDevPassSource({ rawJson: JSON.stringify(json), dev: false });
  await expect(source.mint(request)).rejects.toMatchObject({ code: "unconfigured" });
});

test("an unconfigured HTTP seam refuses without making a request", async () => {
  let calls = 0;
  const source = createHttpPassSource({
    fetchImpl: (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch
  });
  await expect(source.mint(request)).rejects.toBeInstanceOf(PassSourceError);
  expect(calls).toBe(0);
});

test("the HTTP seam performs challenge -> exact signature -> mint", async () => {
  const { fetchImpl, calls } = sequence([
    () =>
      response(200, {
        nonceId: "nonce-id",
        nonce: base64UrlEncode(nonce),
        expiresAt: "2099-01-01T00:00:00.000Z"
      }),
    () => response(200, mintResponse)
  ]);
  const source = createHttpPassSource({ url: "/api/relay/pass", fetchImpl });
  const expectedSignature = ed25519.sign(
    relayPassMessage(nonce, base64UrlDecode(vectors.ownerAuthPub)),
    deriveRelayAuthKey(accountSecret)
  );
  let signedMessage: Uint8Array | null = null;
  const pass = await source.mint({
    ...request,
    sign: (message) => {
      signedMessage = message;
      return ed25519.sign(message, deriveRelayAuthKey(accountSecret));
    }
  });
  expect(pass).toEqual(mintResponse);
  expect(signedMessage === null ? null : Array.from(signedMessage)).toEqual(
    Array.from(relayPassMessage(nonce, base64UrlDecode(vectors.ownerAuthPub)))
  );
  expect(calls.map((call) => call.url)).toEqual(["/api/relay/pass/challenge", "/api/relay/pass"]);
  expect(calls[0]?.init).toMatchObject({
    method: "GET",
    credentials: "include",
    cache: "no-store"
  });
  expect(calls[1]?.init).toMatchObject({
    method: "POST",
    credentials: "include",
    cache: "no-store"
  });
  const body = JSON.parse(String(calls[1]?.init?.body)) as Record<string, unknown>;
  expect(body).toEqual({
    ownerAuthPub: vectors.ownerAuthPub,
    nonceId: "nonce-id",
    signature: base64UrlEncode(expectedSignature)
  });
  expect(body).not.toHaveProperty("purpose");
  const serialized = `${JSON.stringify(body)} ${calls.map((call) => call.url).join(" ")}`;
  expect(serialized).not.toContain(vectors.writeKey);
  expect(serialized).not.toContain(vectors.mnemonic);
  expect(serialized).not.toContain(base64UrlEncode(accountSecret));
});

test("challenge and mint statuses map to distinct pass-source errors", async () => {
  const cases: Array<[number, string]> = [
    [401, "unauthorized"],
    [403, "forbidden"],
    [429, "rate-limited"],
    [503, "unavailable"]
  ];
  for (const [status, code] of cases) {
    const challenge = sequence([() => response(status, { error: "x" })]);
    const source = createHttpPassSource({ url: "/api/relay/pass", fetchImpl: challenge.fetchImpl });
    await expect(source.mint(request)).rejects.toMatchObject({ code });
  }
});

test("mint statuses map to distinct pass-source errors", async () => {
  const cases: Array<[number, string]> = [
    [401, "unauthorized"],
    [403, "forbidden"],
    [429, "rate-limited"],
    [503, "unavailable"]
  ];
  for (const [status, code] of cases) {
    const { fetchImpl } = sequence([
      () =>
        response(200, {
          nonceId: "nonce-id",
          nonce: base64UrlEncode(nonce),
          expiresAt: "2099-01-01T00:00:00.000Z"
        }),
      () => response(status, { error: "x" })
    ]);
    const source = createHttpPassSource({ url: "/api/relay/pass", fetchImpl });
    await expect(
      source.mint({
        ...request,
        sign: () => new Uint8Array(64).fill(9)
      })
    ).rejects.toMatchObject({ code });
  }
});

test("the mint body carries replace when requested and omits register", async () => {
  const challengeResponse = () =>
    response(200, {
      nonceId: "nonce-id",
      nonce: base64UrlEncode(nonce),
      expiresAt: "2099-01-01T00:00:00.000Z"
    });
  const { fetchImpl, calls } = sequence([
    challengeResponse,
    () => response(200, mintResponse),
    challengeResponse,
    () => response(200, mintResponse)
  ]);
  const source = createHttpPassSource({ url: "/api/relay/pass", fetchImpl });

  await source.mint({ ...request, purpose: "replace" });
  await source.mint({ ...request, purpose: "register" });

  const replaceBody = JSON.parse(String(calls[1]?.init?.body)) as Record<string, unknown>;
  const registerBody = JSON.parse(String(calls[3]?.init?.body)) as Record<string, unknown>;
  expect(replaceBody.purpose).toBe("replace");
  expect(registerBody).not.toHaveProperty("purpose");
});

test("409 replace_required maps by purpose and a superseded body is a plain refusal", async () => {
  const challenge = () =>
    response(200, {
      nonceId: "nonce-id",
      nonce: base64UrlEncode(nonce),
      expiresAt: "2099-01-01T00:00:00.000Z"
    });

  const registration = sequence([challenge, () => response(409, { error: "replace_required" })]);
  const registerError = createHttpPassSource({
    url: "/api/relay/pass",
    fetchImpl: registration.fetchImpl
  }).mint({ ...request, purpose: "register" });
  await expect(registerError).rejects.toMatchObject({
    code: "replace-required",
    message:
      "This account already has a workspace on the relay. Replace its relay registration to continue."
  });

  const replacement = sequence([challenge, () => response(409, { error: "replace_required" })]);
  const replaceError = createHttpPassSource({
    url: "/api/relay/pass",
    fetchImpl: replacement.fetchImpl
  }).mint({ ...request, purpose: "replace" });
  // A refused replace is not the replace-required state: it must not offer the
  // Replace action again.
  await expect(replaceError).rejects.toMatchObject({
    code: "refused",
    message:
      "The relay refused to replace this account's registration. Sign in again with the current Account Secret, then retry."
  });

  // The backend no longer emits `superseded_key`; if an old body says it, it is
  // just an unentitled 403, not a special reset verdict.
  const superseded = sequence([challenge, () => response(403, { error: "superseded_key" })]);
  await expect(
    createHttpPassSource({ url: "/api/relay/pass", fetchImpl: superseded.fetchImpl }).mint(request)
  ).rejects.toMatchObject({ code: "forbidden" });
});

test("an unrecognized or unreadable 409/403 is a non-retryable refusal", async () => {
  const challenge = () =>
    response(200, {
      nonceId: "nonce-id",
      nonce: base64UrlEncode(nonce),
      expiresAt: "2099-01-01T00:00:00.000Z"
    });
  const cases: Array<() => Response> = [
    () => response(409, { error: "something_else" }),
    () => new Response("not json", { status: 409 }),
    () => new Response("", { status: 409 }),
    () => new Response("not json", { status: 403 }),
    () => new Response("", { status: 403 })
  ];
  for (const errorResponse of cases) {
    const { fetchImpl } = sequence([challenge, errorResponse]);
    const source = createHttpPassSource({ url: "/api/relay/pass", fetchImpl });
    await expect(source.mint(request)).rejects.toMatchObject({ code: "refused" });
  }
});

test("the HTTP seam aborts a hung request", async () => {
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }) as unknown as typeof fetch;
  const source = createHttpPassSource({
    url: "/api/relay/pass",
    fetchImpl,
    timeoutMs: 5
  });
  await expect(source.mint(request)).rejects.toMatchObject({ code: "unavailable" });
});

test("a malformed challenge is rejected", async () => {
  const { fetchImpl } = sequence([() => response(200, { nonceId: "nonce-id", nonce: "bad" })]);
  const source = createHttpPassSource({ url: "/api/relay/pass", fetchImpl });
  await expect(source.mint(request)).rejects.toMatchObject({ code: "invalid" });
});

test("409 workspace_reset maps for both register and replace", async () => {
  const challenge = () =>
    response(200, {
      nonceId: "nonce-id",
      nonce: base64UrlEncode(nonce),
      expiresAt: "2099-01-01T00:00:00.000Z"
    });
  for (const purpose of ["register", "replace"] as const) {
    const reset = sequence([challenge, () => response(409, { error: "workspace_reset" })]);
    const error = createHttpPassSource({
      url: "/api/relay/pass",
      fetchImpl: reset.fetchImpl
    }).mint({ ...request, purpose });
    await expect(error).rejects.toMatchObject({ code: "workspace_reset" });
  }
});
