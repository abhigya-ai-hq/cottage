import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  admissionUnanswered,
  checkRelayAdmission,
  checkRelayAdmissions,
  createRelayTransport,
  devQuotaId,
  M1_DEV_QUOTA_BYTES,
  registerRelayOwner,
  type RelayFetch
} from "./relay";
import {
  base64UrlDecode,
  base64UrlEncode,
  createTranscript,
  identityFrom,
  sha256Bytes
} from "./relayAuth";
import { createM1Owner } from "./owner";
import { createRelayTransports } from "./evoluRuntime";
import { PassSourceError } from "./passSource";
import { MnemonicFromString, createAppOwner, mnemonicToOwnerSecret } from "@evolu/common";

interface Vectors {
  readonly mnemonic: string;
  readonly origin: string;
  readonly ownerId: string;
  readonly writeKey: string;
  readonly ownerAuthPub: string;
  readonly writeKeyHash: string;
  readonly challenge: string;
  readonly passBytes: string;
}

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/relayPassVectors.json", import.meta.url), "utf8")
) as Vectors;
const parsedMnemonic = MnemonicFromString.fromUnknown(vectors.mnemonic);
if (!parsedMnemonic.ok) throw new Error("invalid test mnemonic");
const fixtureAccountSecret = mnemonicToOwnerSecret(parsedMnemonic.value);
const fixtureAppOwner = createAppOwner(fixtureAccountSecret);
const fixtureIdentity = identityFrom(fixtureAppOwner, fixtureAccountSecret);
const passSignature = base64UrlEncode(new Uint8Array(64).fill(7));

const OWNER_ID = "owner-abc123";
const TOKEN = "dev-token-for-tests";

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function recordingFetch(responses: Array<() => Response | Promise<Response>>): {
  fetchImpl: RelayFetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error("unexpected request");
      return next();
    }
  };
}

test("dev registration posts the exact body and header, then requires active status", async () => {
  const { fetchImpl, calls } = recordingFetch([
    () => jsonResponse(200, { ownerId: OWNER_ID, status: "active" }),
    () => jsonResponse(200, { ownerId: OWNER_ID, status: "active" })
  ]);

  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID,
    devToken: TOKEN,
    dev: true
  });

  expect(result).toEqual({ status: "admitted", mode: "dev" });
  expect(calls).toHaveLength(2);

  const [registration, status] = calls;
  expect(registration?.url).toBe("/relay/dev/owners");
  expect(registration?.init?.method).toBe("POST");
  expect((registration?.init?.headers as Record<string, string>).authorization).toBe(
    `Bearer ${TOKEN}`
  );
  expect(JSON.parse(String(registration?.init?.body))).toEqual({
    ownerId: OWNER_ID,
    quotaId: devQuotaId(OWNER_ID),
    quotaBytes: M1_DEV_QUOTA_BYTES
  });

  expect(status?.url).toBe(`/relay/dev/owners/${OWNER_ID}`);
  expect(status?.init?.method).toBe("GET");
  expect((status?.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
});

test("a 404 after dev registration is blocked, not admitted", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(200, {}),
    () => jsonResponse(404, { error: "not_found" })
  ]);

  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID,
    devToken: TOKEN,
    dev: true
  });

  expect(result.status).toBe("blocked");
  if (result.status === "blocked") expect(result.reason).toBe("registration-required");
});

test("a non-active owner is blocked", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(200, {}),
    () => jsonResponse(200, { ownerId: OWNER_ID, status: "suspended" })
  ]);

  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID,
    devToken: TOKEN,
    dev: true
  });

  expect(result.status).toBe("blocked");
  if (result.status === "blocked") expect(result.reason).toBe("inactive");
});

test("without a dev token there is no POST, only the public status lookup", async () => {
  const { fetchImpl, calls } = recordingFetch([
    () => jsonResponse(200, { ownerId: OWNER_ID, status: "active" })
  ]);

  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID,
    dev: true
  });

  expect(result).toEqual({ status: "admitted", mode: "pass" });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(`/relay/owners/${OWNER_ID}/status`);
  expect(calls[0]?.init?.method).toBe("GET");
});

test("a production build refuses to use a dev token even if one is supplied", async () => {
  const { fetchImpl, calls } = recordingFetch([() => jsonResponse(404, { error: "not_found" })]);

  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID,
    devToken: TOKEN,
    dev: false
  });

  expect(result.status).toBe("blocked");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(`/relay/owners/${OWNER_ID}/status`);
  expect(calls[0]?.init?.headers).toBeUndefined();
});

test("a public 503 admission_not_configured is a blocked caveat, not owner refusal", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(503, { error: "admission_not_configured" })
  ]);

  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID
  });

  expect(result.status).toBe("blocked");
  if (result.status === "blocked") {
    expect(result.reason).toBe("public-lookup-unconfigured");
    expect(result.message).toContain("admission keys are not configured");
  }
});

test("a hung relay times out instead of hanging onboarding", async () => {
  const fetchImpl: RelayFetch = () => new Promise<Response>(() => {});
  const started = Date.now();
  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID,
    devToken: TOKEN,
    dev: true,
    timeoutMs: 5
  });

  expect(result.status).toBe("retryable");
  if (result.status === "retryable") expect(result.reason).toBe("timeout");
  expect(Date.now() - started).toBeLessThan(2_000);
});

test("the dev token is never logged", async () => {
  const original = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info
  };
  const messages: string[] = [];
  for (const key of ["log", "error", "warn", "info"] as const) {
    console[key] = (...args: unknown[]) => {
      messages.push(args.map(String).join(" "));
    };
  }

  try {
    const { fetchImpl } = recordingFetch([() => jsonResponse(500, { error: "internal_error" })]);
    const result = await checkRelayAdmission({
      fetchImpl,
      httpBase: "/relay",
      ownerId: OWNER_ID,
      devToken: TOKEN,
      dev: true
    });
    expect(result.status).toBe("error");
    expect(messages.join("\n")).not.toContain(TOKEN);
  } finally {
    console.log = original.log;
    console.error = original.error;
    console.warn = original.warn;
    console.info = original.info;
  }
});

test("the owner-scoped WebSocket URL contains the exact owner id and no secret", () => {
  const owner = createM1Owner(new Uint8Array(32).fill(5));
  const transport = createRelayTransport(owner, "ws://127.0.0.1:4400/");
  expect(transport.type).toBe("WebSocket");
  expect(String(transport.url)).toBe(`ws://127.0.0.1:4400/?ownerId=${owner.id}`);
  expect(String(transport.url)).not.toContain(vectors.mnemonic);
});

test("status-first skips challenge/register for an already-active owner", async () => {
  const { fetchImpl, calls } = recordingFetch([
    () => jsonResponse(200, { ownerId: vectors.ownerId, status: "active" })
  ]);
  const result = await registerRelayOwner({
    fetchImpl,
    httpBase: "/relay",
    ownerId: vectors.ownerId,
    identity: fixtureIdentity,
    pass: { pass: vectors.passBytes, passSignature }
  });
  expect(result.status).toBe("admitted");
  expect(calls.map((call) => call.url)).toEqual([`/relay/owners/${vectors.ownerId}/status`]);
});

test("registration uses the challenge origin verbatim and the exact pass", async () => {
  const challengeOrigin = "https://relay.example:8443";
  const { fetchImpl, calls } = recordingFetch([
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: challengeOrigin,
        expiresAt: "2099-01-01T00:00:00.000Z"
      }),
    () => jsonResponse(200, { ownerId: vectors.ownerId, status: "active" })
  ]);

  const result = await registerRelayOwner({
    fetchImpl,
    httpBase: "/relay",
    ownerId: vectors.ownerId,
    identity: fixtureIdentity,
    pass: { pass: vectors.passBytes, passSignature }
  });
  expect(result.status).toBe("admitted");
  expect(calls.map((call) => call.url)).toEqual([
    `/relay/owners/${vectors.ownerId}/status`,
    "/relay/owners/challenge",
    "/relay/owners/register"
  ]);

  const challengeCall = calls[1]!;
  expect(JSON.parse(String(challengeCall.init?.body))).toEqual({ ownerId: vectors.ownerId });
  const registerBody = JSON.parse(String(calls[2]!.init?.body)) as Record<string, unknown>;
  const transcript = createTranscript({
    origin: challengeOrigin,
    ownerId: vectors.ownerId,
    passHash: sha256Bytes(base64UrlDecode(vectors.passBytes)),
    ownerAuthPub: fixtureIdentity.ownerAuthPub,
    writeKeyHash: fixtureIdentity.writeKeyHash,
    challenge: base64UrlDecode(vectors.challenge, 32)
  });
  expect(registerBody.ownerProofSignature).toBe(
    base64UrlEncode(fixtureIdentity.signOwnerProof(transcript))
  );
  expect(registerBody.pass).toBe(vectors.passBytes);
  expect(registerBody.passSignature).toBe(passSignature);
  expect(registerBody.ownerAuthPub).toBe(vectors.ownerAuthPub);
  expect(registerBody.writeKey).toBe(vectors.writeKey);
  expect(JSON.stringify(registerBody)).not.toContain(vectors.mnemonic);
  expect(calls.map((call) => call.url).join(" ")).not.toContain(vectors.mnemonic);
  expect(calls.map((call) => call.url).join(" ")).not.toContain(vectors.writeKey);
  const registerString = JSON.stringify(registerBody);
  expect(registerString.indexOf(vectors.writeKey)).toBe(
    registerString.lastIndexOf(vectors.writeKey)
  );
});

test("409 already_registered is a conflict, not a successful admission", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: vectors.origin
      }),
    () => jsonResponse(409, { error: "already_registered" })
  ]);
  const result = await registerRelayOwner({
    fetchImpl,
    httpBase: "/relay",
    ownerId: vectors.ownerId,
    identity: fixtureIdentity,
    pass: { pass: vectors.passBytes, passSignature }
  });
  expect(result.status).toBe("blocked");
  if (result.status === "blocked") expect(result.reason).toBe("registration-conflict");
});

test("409 refresh_required is a distinct retryable state", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: vectors.origin
      }),
    () => jsonResponse(409, { error: "refresh_required" })
  ]);
  const result = await registerRelayOwner({
    fetchImpl,
    httpBase: "/relay",
    ownerId: vectors.ownerId,
    identity: fixtureIdentity,
    pass: { pass: vectors.passBytes, passSignature }
  });
  expect(result.status).toBe("retryable");
  if (result.status === "retryable") expect(result.reason).toBe("refresh-required");
});

test("429 registration is retryable", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: vectors.origin
      }),
    () => jsonResponse(429, { error: "rate_limited" })
  ]);
  const result = await registerRelayOwner({
    fetchImpl,
    httpBase: "/relay",
    ownerId: vectors.ownerId,
    identity: fixtureIdentity,
    pass: { pass: vectors.passBytes, passSignature }
  });
  expect(result.status).toBe("retryable");
  if (result.status === "retryable") expect(result.reason).toBe("rate-limited");
});

test("checkRelayAdmission mints a pass only on 404 and admits the registered owner", async () => {
  const { fetchImpl, calls } = recordingFetch([
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: vectors.origin
      }),
    () => jsonResponse(200, { ownerId: vectors.ownerId, status: "active" })
  ]);
  let mints = 0;
  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret,
    passSource: {
      async mint() {
        mints += 1;
        return { pass: vectors.passBytes, passSignature };
      }
    }
  });
  expect(result).toEqual({ status: "admitted", mode: "pass" });
  expect(mints).toBe(1);
  expect(calls).toHaveLength(3);
});

test("503 admission_not_configured is a configuration error, not an owner refusal", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: vectors.origin
      }),
    () => jsonResponse(503, { error: "admission_not_configured" })
  ]);
  const result = await registerRelayOwner({
    fetchImpl,
    httpBase: "/relay",
    ownerId: vectors.ownerId,
    identity: fixtureIdentity,
    pass: { pass: vectors.passBytes, passSignature }
  });
  expect(result).toEqual({
    status: "configuration-error",
    message: "Relay pass registration is not configured on the server."
  });
});

test("the registration proof never logs or errors with the phrase or write key", async () => {
  const original = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info
  };
  const messages: string[] = [];
  for (const key of ["log", "error", "warn", "info"] as const) {
    console[key] = (...args: unknown[]) => messages.push(args.map(String).join(" "));
  }
  try {
    const { fetchImpl, calls } = recordingFetch([
      () => jsonResponse(404, { error: "not_found" }),
      () =>
        jsonResponse(200, {
          challengeId: "challenge-1",
          challenge: vectors.challenge,
          origin: vectors.origin
        }),
      () => jsonResponse(400, { error: "invalid_signature" })
    ]);
    const result = await registerRelayOwner({
      fetchImpl,
      httpBase: "/relay",
      ownerId: vectors.ownerId,
      identity: fixtureIdentity,
      pass: { pass: vectors.passBytes, passSignature }
    });
    expect(result.status).toBe("error");
    expect(messages.join("\n")).not.toContain(vectors.mnemonic);
    expect(messages.join("\n")).not.toContain(vectors.writeKey);
    expect(JSON.stringify(calls.slice(0, 2))).not.toContain(vectors.writeKey);
    // The relay contract requires the write key only in the final register body.
    expect(JSON.parse(String(calls[2]!.init?.body)).writeKey).toBe(vectors.writeKey);
  } finally {
    console.log = original.log;
    console.error = original.error;
    console.warn = original.warn;
    console.info = original.info;
  }
});

test("an unconfigured pass source is blocked, not endlessly retryable", async () => {
  const { fetchImpl } = recordingFetch([() => jsonResponse(404, { error: "not_found" })]);
  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret,
    passSource: {
      async mint() {
        throw new PassSourceError("unconfigured", "not configured");
      }
    }
  });
  expect(result.status).toBe("blocked");
  if (result.status === "blocked") expect(result.reason).toBe("pass-issuance-unconfigured");
});

test("checkRelayAdmission mints with the requested purpose and defaults to register", async () => {
  async function admit(purpose?: "register" | "replace") {
    const { fetchImpl } = recordingFetch([
      () => jsonResponse(404, { error: "not_found" }),
      () =>
        jsonResponse(200, {
          challengeId: "challenge-1",
          challenge: vectors.challenge,
          origin: vectors.origin
        }),
      () => jsonResponse(200, { ownerId: vectors.ownerId, status: "active" })
    ]);
    const mints: Array<{ readonly purpose?: string }> = [];
    const result = await checkRelayAdmission({
      fetchImpl,
      httpBase: "/relay",
      appOwner: fixtureAppOwner,
      accountSecret: fixtureAccountSecret,
      ...(purpose === undefined ? {} : { passPurpose: purpose }),
      passSource: {
        async mint(request) {
          mints.push({ purpose: request.purpose });
          return { pass: vectors.passBytes, passSignature };
        }
      }
    });
    expect(result).toEqual({ status: "admitted", mode: "pass" });
    return mints[0]?.purpose;
  }

  expect(await admit("replace")).toBe("replace");
  expect(await admit()).toBe("register");
});

test("replace-required is a blocked reset verdict, not a retry loop", async () => {
  const { fetchImpl } = recordingFetch([() => jsonResponse(404, { error: "not_found" })]);
  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret,
    passSource: {
      async mint() {
        throw new PassSourceError(
          "replace-required",
          "This account already has a workspace on the relay. Replace its relay registration to continue."
        );
      }
    }
  });
  expect(result).toEqual({
    status: "blocked",
    reason: "replace-required",
    message:
      "This account already has a workspace on the relay. Replace its relay registration to continue."
  });
});

test("a refused pass with no readable reason is blocked, not retryable", async () => {
  const { fetchImpl } = recordingFetch([() => jsonResponse(404, { error: "not_found" })]);
  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret,
    passSource: {
      async mint() {
        throw new PassSourceError(
          "refused",
          "The relay pass service refused this request without a reason. Sign in again, then retry."
        );
      }
    }
  });
  expect(result).toEqual({
    status: "blocked",
    reason: "pass-refused",
    message:
      "The relay pass service refused this request without a reason. Sign in again, then retry."
  });
});

test("a sign-in or entitlement refusal is pass-refused, not an unconfigured build", async () => {
  const cases: Array<() => PassSourceError> = [
    () => new PassSourceError("unauthorized", "Sign in again before requesting a relay pass."),
    () => new PassSourceError("forbidden", "This account is not entitled to request a relay pass.")
  ];
  for (const makeError of cases) {
    const { fetchImpl } = recordingFetch([() => jsonResponse(404, { error: "not_found" })]);
    const result = await checkRelayAdmission({
      fetchImpl,
      httpBase: "/relay",
      appOwner: fixtureAppOwner,
      accountSecret: fixtureAccountSecret,
      passSource: {
        async mint() {
          throw makeError();
        }
      }
    });
    expect(result.status).toBe("blocked");
    if (result.status === "blocked") expect(result.reason).toBe("pass-refused");
  }
});

test("a refused replace is pass-refused and never re-offers replace", async () => {
  const { fetchImpl } = recordingFetch([() => jsonResponse(404, { error: "not_found" })]);
  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret,
    passPurpose: "replace",
    passSource: {
      async mint() {
        throw new PassSourceError(
          "refused",
          "The relay refused to replace this account's registration. Sign in again with the current Account Secret, then retry."
        );
      }
    }
  });
  expect(result.status).toBe("blocked");
  if (result.status === "blocked") expect(result.reason).toBe("pass-refused");
});

test("checkRelayAdmissions forwards replace to the mint and the dev fallback", async () => {
  const { fetchImpl, calls } = recordingFetch([
    // The dev shortcut is refused for this relay, so the pass path runs.
    () => jsonResponse(503, { error: "admission_not_configured" }),
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: vectors.origin
      }),
    () => jsonResponse(200, { ownerId: vectors.ownerId, status: "active" })
  ]);
  const mints: Array<{ readonly purpose?: string }> = [];
  const result = await checkRelayAdmissions({
    fetchImpl,
    relayTargets: [{ label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" }],
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret,
    passPurpose: "replace",
    devToken: TOKEN,
    dev: true,
    passSource: {
      async mint(request) {
        mints.push({ purpose: request.purpose });
        return { pass: vectors.passBytes, passSignature };
      }
    }
  });
  expect(result.status).toBe("admitted");
  expect(mints).toEqual([{ purpose: "replace" }]);
  expect(calls.map((call) => call.url)).toEqual([
    "/relay/dev/owners",
    `/relay/owners/${vectors.ownerId}/status`,
    "/relay/owners/challenge",
    "/relay/owners/register"
  ]);
});

test("two relays: one active is enough and the down relay stays pending", async () => {
  const fetchImpl: RelayFetch = async (input) =>
    input.startsWith("/relay-b/")
      ? jsonResponse(503, { error: "unavailable" })
      : jsonResponse(200, { ownerId: vectors.ownerId, status: "active" });
  const result = await checkRelayAdmissions({
    fetchImpl,
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret
  });
  expect(result.status).toBe("admitted");
  if (result.status === "admitted") {
    expect(result.registeredRelays).toEqual(["relay-a"]);
    expect(result.pendingRelays?.map((entry) => entry.label)).toEqual(["relay-b"]);
  }
});

test("a blocked relay is reported but does not pause sync through an admitted relay", async () => {
  const fetchImpl: RelayFetch = async (input) =>
    input.startsWith("/relay-b/")
      ? jsonResponse(200, { ownerId: vectors.ownerId, status: "suspended" })
      : jsonResponse(200, { ownerId: vectors.ownerId, status: "active" });
  const result = await checkRelayAdmissions({
    fetchImpl,
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret
  });
  expect(result.status).toBe("admitted");
  if (result.status === "admitted") {
    expect(result.registeredRelays).toEqual(["relay-a"]);
    expect(result.pendingRelays).toBeUndefined();
    expect(result.blockedRelays).toEqual([
      {
        label: "relay-b",
        reason: "inactive",
        message: "This workspace is not active on the relay."
      }
    ]);
    // The result carries the raw relay message for diagnostics only; the UI
    // composes its own safe reason text.
    expect(result.blockedRelays?.[0]?.message).toBe("This workspace is not active on the relay.");
  }
});

test("a pending relay does not turn an admission into a block", async () => {
  const fetchImpl: RelayFetch = async (input) =>
    input.startsWith("/relay-b/")
      ? jsonResponse(503, { error: "unavailable" })
      : jsonResponse(200, { ownerId: vectors.ownerId, status: "active" });
  const result = await checkRelayAdmissions({
    fetchImpl,
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret
  });
  expect(result.status).toBe("admitted");
  if (result.status === "admitted") {
    expect(result.registeredRelays).toEqual(["relay-a"]);
    expect(result.pendingRelays?.map((entry) => entry.label)).toEqual(["relay-b"]);
    expect(result.blockedRelays).toBeUndefined();
  }
});

test("every relay blocked is a block, not a partial admission", async () => {
  const fetchImpl: RelayFetch = async () =>
    jsonResponse(200, { ownerId: vectors.ownerId, status: "suspended" });
  const result = await checkRelayAdmissions({
    fetchImpl,
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret
  });
  expect(result).toEqual({
    status: "blocked",
    reason: "inactive",
    message: "This workspace is not active on the relay."
  });
});

test("with nothing admitted a blocked verdict outranks a retryable one", async () => {
  const fetchImpl: RelayFetch = async (input) => {
    if (input.startsWith("/relay-b/")) throw new TypeError("fetch failed");
    return jsonResponse(200, { ownerId: vectors.ownerId, status: "suspended" });
  };
  const result = await checkRelayAdmissions({
    fetchImpl,
    relayTargets: [
      { label: "relay-a", wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay" },
      { label: "relay-b", wsUrl: "ws://127.0.0.1:4410/", httpUrl: "/relay-b" }
    ],
    appOwner: fixtureAppOwner,
    accountSecret: fixtureAccountSecret
  });
  expect(result).toEqual({
    status: "blocked",
    reason: "inactive",
    message: "This workspace is not active on the relay."
  });
});

test("Evolu gets one transport for every relay URL", () => {
  const owner = createM1Owner(new Uint8Array(32).fill(2));
  const transports = createRelayTransports(owner, ["ws://127.0.0.1:4400/", "ws://127.0.0.1:4410/"]);
  expect(transports).toHaveLength(2);
  expect(transports.map((transport) => String(transport.url))).toEqual([
    `ws://127.0.0.1:4400/?ownerId=${owner.id}`,
    `ws://127.0.0.1:4410/?ownerId=${owner.id}`
  ]);
});

test("a failed request means the relay was never heard from, not that it refused", async () => {
  const fetchImpl: RelayFetch = async () => {
    throw new TypeError("fetch failed");
  };
  const result = await checkRelayAdmission({ fetchImpl, httpBase: "/relay", ownerId: OWNER_ID });
  expect(result).toEqual({
    status: "retryable",
    reason: "network",
    message: "The relay could not be reached. Check the relay and try again."
  });
  expect(admissionUnanswered(result)).toBe(true);
});

test("a slow relay is unanswered, and is not called unreachable", async () => {
  const fetchImpl: RelayFetch = () => new Promise<Response>(() => {});
  const result = await checkRelayAdmission({
    fetchImpl,
    httpBase: "/relay",
    ownerId: OWNER_ID,
    timeoutMs: 1
  });
  expect(result.status).toBe("retryable");
  // Local history is still readable, so the caller may open the owner. But the
  // copy must not say the relay cannot be reached: it answered nothing yet,
  // and a slow control plane on a working path is the ordinary cause.
  expect(admissionUnanswered(result)).toBe(true);
  if (result.status === "retryable") {
    expect(result.reason).toBe("timeout");
    expect(result.message).toBe("The relay status check timed out. Try again.");
  }
});

test("a server refusal, a rate limit and a success leave the relay answered", async () => {
  const blocked = await checkRelayAdmission({
    fetchImpl: async () => jsonResponse(404, { error: "not_found" }),
    httpBase: "/relay",
    ownerId: OWNER_ID
  });
  expect(blocked).toEqual({
    status: "blocked",
    reason: "registration-required",
    message: "Relay pass registration requires an owner identity."
  });
  expect(admissionUnanswered(blocked)).toBe(false);

  const limited = await checkRelayAdmission({
    fetchImpl: async () => jsonResponse(429, { error: "rate_limited" }),
    httpBase: "/relay",
    ownerId: OWNER_ID
  });
  expect(limited.status).toBe("retryable");
  expect(admissionUnanswered(limited)).toBe(false);

  const admitted = await checkRelayAdmission({
    fetchImpl: async () => jsonResponse(200, { ownerId: OWNER_ID, status: "active" }),
    httpBase: "/relay",
    ownerId: OWNER_ID
  });
  expect(admitted).toEqual({ status: "admitted", mode: "pass" });
  expect(admissionUnanswered(admitted)).toBe(false);
});

test("a build with no relay is a configuration error, not an offline device", async () => {
  const result = await checkRelayAdmissions({
    fetchImpl: async () => jsonResponse(200, {}),
    relayTargets: []
  });
  expect(result).toEqual({
    status: "error",
    message: "No relay is configured. Set VITE_RELAY_WS_URLS."
  });
  expect(admissionUnanswered(result)).toBe(false);
});

test("409 stale_token is a distinct workspace-reset admission state", async () => {
  const { fetchImpl } = recordingFetch([
    () => jsonResponse(404, { error: "not_found" }),
    () =>
      jsonResponse(200, {
        challengeId: "challenge-1",
        challenge: vectors.challenge,
        origin: vectors.origin
      }),
    () => jsonResponse(409, { error: "stale_token" })
  ]);
  const result = await registerRelayOwner({
    fetchImpl,
    httpBase: "/relay",
    ownerId: vectors.ownerId,
    identity: fixtureIdentity,
    pass: { pass: vectors.passBytes, passSignature }
  });
  expect(result.status).toBe("blocked");
  if (result.status === "blocked") expect(result.reason).toBe("workspace-reset");
});
