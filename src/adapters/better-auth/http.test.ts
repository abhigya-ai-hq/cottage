import { expect, test } from "bun:test";
import {
  configuredAuthBaseUrl,
  createBetterAuthClient,
  createPasswordResetClient,
  DEFAULT_AUTH_BASE_URL,
  PasswordResetFailure,
  safePasswordResetMessage,
  type AuthFetch,
  type PasswordResetErrorCode
} from "./http";
import { AuthFailure, safeAuthMessage } from "@/ports/auth";
import type { AuthErrorCode } from "@/ports/auth";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>): {
  calls: FetchCall[];
  fetch: AuthFetch;
} {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: async (url, init = {}) => {
      const call = { url, init };
      calls.push(call);
      return handler(call);
    }
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

async function expectFailure(
  promise: Promise<unknown>,
  code: AuthErrorCode,
  status?: number
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(AuthFailure);
  const failure = caught as AuthFailure;
  expect(failure.code).toBe(code);
  if (status === undefined) {
    expect(failure.status).toBeUndefined();
  } else {
    expect(failure.status).toBe(status);
  }
}

test("defaults to the same-origin auth base and trims a trailing slash", () => {
  expect(DEFAULT_AUTH_BASE_URL).toBe("/api/auth");
  expect(configuredAuthBaseUrl(undefined)).toBe("/api/auth");
  expect(configuredAuthBaseUrl("")).toBe("/api/auth");
  expect(configuredAuthBaseUrl(" /api/auth/ ")).toBe("/api/auth");
});

test("accepts only the page origin or a root-relative auth base", () => {
  expect(configuredAuthBaseUrl("https://app.example/api/auth///", "https://app.example")).toBe(
    "https://app.example/api/auth"
  );
  expect(configuredAuthBaseUrl("https://other.example/api/auth", "https://app.example")).toBe(
    "/api/auth"
  );
  expect(configuredAuthBaseUrl("https://app.example/api/auth", null)).toBe("/api/auth");
  expect(configuredAuthBaseUrl("//other.example/api/auth", "https://app.example")).toBe(
    "/api/auth"
  );
  expect(configuredAuthBaseUrl("api/auth", "https://app.example")).toBe("/api/auth");
  expect(configuredAuthBaseUrl("/api/auth?target=other", "https://app.example")).toBe("/api/auth");
  expect(configuredAuthBaseUrl("/api/auth#fragment", "https://app.example")).toBe("/api/auth");
  expect(
    configuredAuthBaseUrl("https://user:pass@app.example/api/auth", "https://app.example")
  ).toBe("/api/auth");
});

test("sign-in posts the exact URL and body with the session cookie", async () => {
  const { calls, fetch } = stubFetch(() => json({}, 200));
  const client = createBetterAuthClient({ baseUrl: "/api/auth", fetch });

  await client.signIn({ email: "person@example.test", password: "not-the-password" });

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("/api/auth/sign-in/email");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(calls[0]?.init.headers).toMatchObject({ "Content-Type": "application/json" });
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
    email: "person@example.test",
    password: "not-the-password"
  });
});

test("sign-up posts the required name and password to the exact URL", async () => {
  const { calls, fetch } = stubFetch(() => json({ token: "session-token" }));
  const client = createBetterAuthClient({ fetch });

  const result = await client.signUp({
    email: "person@example.test",
    password: "a-long-enough-password",
    name: "Person"
  });

  expect(result).toEqual({ sessionCreated: true });
  expect(calls[0]?.url).toBe("/api/auth/sign-up/email");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
    email: "person@example.test",
    password: "a-long-enough-password",
    name: "Person"
  });
});

test("sign-up reports that email verification is still required", async () => {
  const { fetch } = stubFetch(() => json({ token: null, user: { id: "user-1" } }));

  const result = await createBetterAuthClient({ fetch }).signUp({
    email: "person@example.test",
    password: "a-long-enough-password",
    name: "Person"
  });

  expect(result).toEqual({ sessionCreated: false });
});

test("sign-up rejects a 200 body it cannot read", async () => {
  const { fetch } = stubFetch(() => new Response("not json", { status: 200 }));

  await expectFailure(
    createBetterAuthClient({ fetch }).signUp({
      email: "person@example.test",
      password: "a-long-enough-password",
      name: "Person"
    }),
    "unknown",
    200
  );
});

test("send-verification-email posts the address with the session cookie", async () => {
  const { calls, fetch } = stubFetch(() => new Response(null, { status: 200 }));
  const client = createBetterAuthClient({ fetch });

  await client.sendVerificationEmail({ email: "person@example.test" });

  expect(calls[0]?.url).toBe("/api/auth/send-verification-email");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual(
    expect.objectContaining({ email: "person@example.test" })
  );
});

test("send-verification-email maps a 429 to the rate-limit code", async () => {
  const { fetch } = stubFetch(() => new Response("slow down", { status: 429 }));

  await expectFailure(
    createBetterAuthClient({ fetch }).sendVerificationEmail({ email: "person@example.test" }),
    "RATE_LIMITED",
    429
  );
});

test("sign-out posts the session cookie and sends no body", async () => {
  const { calls, fetch } = stubFetch(() => new Response(null, { status: 200 }));
  const client = createBetterAuthClient({ fetch });

  await client.signOut();

  expect(calls[0]?.url).toBe("/api/auth/sign-out");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(calls[0]?.init.body).toBeUndefined();
});

test("get-session returns the opaque id and entitlement, and treats 401 as signed out", async () => {
  const restored = stubFetch(() => json({ user: { id: "user-1", entitled: true } }));
  const client = createBetterAuthClient({ fetch: restored.fetch });

  expect(await client.getSession()).toEqual({ userId: "user-1", entitled: true });
  expect(restored.calls[0]?.url).toBe("/api/auth/get-session");
  expect(restored.calls[0]?.init.method).toBe("GET");
  expect(restored.calls[0]?.init.credentials).toBe("include");
  expect(restored.calls[0]?.init.cache).toBe("no-store");

  const signedOut = stubFetch(() => new Response(null, { status: 401 }));
  const signedOutClient = createBetterAuthClient({ fetch: signedOut.fetch });
  expect(await signedOutClient.getSession()).toBeNull();
});

test("get-session exposes a display email when the body includes one", async () => {
  const { fetch } = stubFetch(() =>
    json({ user: { id: "user-1", email: "person@example.test", entitled: true } })
  );

  expect(await createBetterAuthClient({ fetch }).getSession()).toEqual({
    userId: "user-1",
    entitled: true,
    email: "person@example.test"
  });

  const blank = stubFetch(() => json({ user: { id: "user-1", email: "  ", entitled: true } }));
  expect(await createBetterAuthClient({ fetch: blank.fetch }).getSession()).toEqual({
    userId: "user-1",
    entitled: true
  });
});

test("get-session exposes a display image only when it is an https URL", async () => {
  const { fetch } = stubFetch(() =>
    json({
      user: {
        id: "user-1",
        email: "person@example.test",
        image: "https://lh3.googleusercontent.com/a/photo",
        entitled: true
      }
    })
  );

  expect(await createBetterAuthClient({ fetch }).getSession()).toEqual({
    userId: "user-1",
    entitled: true,
    email: "person@example.test",
    image: "https://lh3.googleusercontent.com/a/photo"
  });

  for (const image of [
    "  ",
    "http://example.test/photo.png",
    `https://example.test/${"a".repeat(2048)}`,
    42
  ]) {
    const rejected = stubFetch(() => json({ user: { id: "user-1", image, entitled: true } }));
    expect(await createBetterAuthClient({ fetch: rejected.fetch }).getSession()).toEqual({
      userId: "user-1",
      entitled: true
    });
  }
});

test("get-session ignores a malformed body instead of treating it as a user", async () => {
  const missingId = stubFetch(() => json({ user: { entitled: true } }));
  expect(await createBetterAuthClient({ fetch: missingId.fetch }).getSession()).toBeNull();

  const notAnObject = stubFetch(() => json(null));
  expect(await createBetterAuthClient({ fetch: notAnObject.fetch }).getSession()).toBeNull();

  const unreadable = stubFetch(() => new Response("not json", { status: 200 }));
  await expectFailure(
    createBetterAuthClient({ fetch: unreadable.fetch }).getSession(),
    "unknown",
    200
  );
});

const ENTITLEMENT_TOKEN = `${Buffer.from(
  JSON.stringify({ sub: "user-1", exp: 4102444800, scope: "chat" })
).toString("base64url")}.c2lnbmF0dXJl`;

test("token minting returns the exact two-part entitlement token and rejects an empty body", async () => {
  const minted = stubFetch(() => json({ token: ENTITLEMENT_TOKEN }));
  expect(await createBetterAuthClient({ fetch: minted.fetch }).mintToken()).toBe(ENTITLEMENT_TOKEN);
  expect(ENTITLEMENT_TOKEN.split(".")).toHaveLength(2);
  expect(minted.calls[0]?.url).toBe("/api/auth/entitlement-token");
  expect(minted.calls[0]?.init.method).toBe("GET");
  expect(minted.calls[0]?.init.credentials).toBe("include");
  expect(minted.calls[0]?.init.cache).toBe("no-store");

  for (const body of [{ token: "" }, {}, null]) {
    const empty = stubFetch(() => json(body));
    await expectFailure(createBetterAuthClient({ fetch: empty.fetch }).mintToken(), "unknown", 200);
  }

  const unreadable = stubFetch(() => new Response("not json", { status: 500 }));
  await expectFailure(
    createBetterAuthClient({ fetch: unreadable.fetch }).mintToken(),
    "unknown",
    500
  );
});

test("token minting maps 401 session gone, 402 entitlement, and 503 auth unavailable", async () => {
  const gone = stubFetch(() => json({ message: "backend secret text" }, 401));
  await expectFailure(createBetterAuthClient({ fetch: gone.fetch }).mintToken(), "unknown", 401);
  const notEntitled = stubFetch(() => json({ message: "backend secret text" }, 402));
  await expectFailure(
    createBetterAuthClient({ fetch: notEntitled.fetch }).mintToken(),
    "entitlement",
    402
  );
  const unavailable = stubFetch(() => new Response("backend secret text", { status: 503 }));
  let caught: unknown;
  try {
    await createBetterAuthClient({ fetch: unavailable.fetch }).mintToken();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AuthFailure);
  expect((caught as AuthFailure).code).toBe("auth_unavailable");
  expect((caught as AuthFailure).status).toBe(503);
  expect((caught as AuthFailure).message).not.toContain("backend secret text");
  expect(AuthFailure.prototype.message).not.toContain("backend secret text");
});

test("control token minting uses the control JWT endpoint and returns the exact token", async () => {
  const controlToken = `${Buffer.from(
    JSON.stringify({ sub: "user-1", exp: 4102444800, entitled: true })
  ).toString(
    "base64url"
  )}.${Buffer.from(JSON.stringify({ alg: "EdDSA" })).toString("base64url")}.c2lnbmF0dXJl`;
  const minted = stubFetch(() => json({ token: controlToken }));
  expect(await createBetterAuthClient({ fetch: minted.fetch }).mintControlToken?.()).toBe(
    controlToken
  );
  expect(controlToken.split(".")).toHaveLength(3);
  expect(minted.calls[0]?.url).toBe("/api/auth/token");
  expect(minted.calls[0]?.url).not.toBe("/api/auth/entitlement-token");
  expect(minted.calls[0]?.init.method).toBe("GET");
  expect(minted.calls[0]?.init.credentials).toBe("include");
  expect(minted.calls[0]?.init.cache).toBe("no-store");

  for (const body of [{ token: "" }, {}, null, { token: 42 }, { access_token: "wrong" }]) {
    const malformed = stubFetch(() => json(body));
    const client = createBetterAuthClient({ fetch: malformed.fetch });
    await expectFailure(client.mintControlToken!(), "unknown", 200);
  }

  const unreadable = stubFetch(() => new Response("not json", { status: 500 }));
  await expectFailure(
    createBetterAuthClient({ fetch: unreadable.fetch }).mintControlToken!(),
    "unknown",
    500
  );
});

test("control token minting maps 401, 402, and 503 without backend text", async () => {
  const cases: [number, string, string][] = [
    [401, "unknown", ""],
    [402, "entitlement", ""],
    [503, "auth_unavailable", ""]
  ];
  for (const [status, code] of cases) {
    const client = createBetterAuthClient({
      fetch: stubFetch(() => json({ message: "backend secret text" }, status)).fetch
    });
    let caught: unknown;
    try {
      await client.mintControlToken?.();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AuthFailure);
    expect((caught as AuthFailure).code).toBe(code as AuthFailure["code"]);
    expect((caught as AuthFailure).status).toBe(status);
    expect((caught as AuthFailure).message).not.toContain("backend secret text");
  }
});

test("maps a 429 to the rate-limit code even when the body is not JSON", async () => {
  const { fetch } = stubFetch(() => new Response("slow down", { status: 429 }));
  const client = createBetterAuthClient({ fetch });

  await expectFailure(
    client.signIn({ email: "person@example.test", password: "whatever-123" }),
    "RATE_LIMITED",
    429
  );
});

test("maps TOO_MANY_REQUESTS to the same rate-limit code", async () => {
  const { fetch } = stubFetch(() => json({ code: "TOO_MANY_REQUESTS" }, 400));
  await expectFailure(
    createBetterAuthClient({ fetch }).signUp({
      email: "person@example.test",
      password: "a-long-enough-password",
      name: "Person"
    }),
    "RATE_LIMITED",
    400
  );
});

test("maps an unreadable 5xx body to the generic code", async () => {
  const { fetch } = stubFetch(() => new Response("not json", { status: 500 }));
  await expectFailure(
    createBetterAuthClient({ fetch }).signUp({
      email: "person@example.test",
      password: "a-long-enough-password",
      name: "Person"
    }),
    "unknown",
    500
  );
});

test("never echoes backend error text, only fixed copy for known codes", async () => {
  const leaked = "Key (email)=(someone@example.test) already exists";
  const { fetch } = stubFetch(() => json({ code: leaked, message: leaked }, 400));

  let caught: unknown;
  try {
    await createBetterAuthClient({ fetch }).signIn({
      email: "person@example.test",
      password: "whatever-123"
    });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(AuthFailure);
  const failure = caught as AuthFailure;
  expect(failure.code).toBe("unknown");
  expect(failure.message).toBe("Sign-in failed. Try again.");
  expect(failure.message).not.toContain("someone@example.test");
  expect(failure.message).not.toContain("Key (email)");
});

test("maps known backend codes and keeps the HTTP status", async () => {
  const cases = [
    ["INVALID_EMAIL_OR_PASSWORD", "INVALID_EMAIL_OR_PASSWORD", 401],
    ["USER_ALREADY_EXISTS", "USER_ALREADY_EXISTS", 409],
    ["PASSWORD_TOO_SHORT", "PASSWORD_TOO_SHORT", 400],
    ["EMAIL_NOT_VERIFIED", "EMAIL_NOT_VERIFIED", 403]
  ] as const;

  for (const [code, expectedCode, status] of cases) {
    const { fetch } = stubFetch(() => json({ code }, status));
    await expectFailure(
      createBetterAuthClient({ fetch }).signIn({
        email: "person@example.test",
        password: "whatever-123"
      }),
      expectedCode,
      status
    );
  }
});

test("a thrown fetch is a network failure with no status", async () => {
  const { fetch } = stubFetch(() => {
    throw new TypeError("offline");
  });

  await expectFailure(
    createBetterAuthClient({ fetch }).signIn({
      email: "person@example.test",
      password: "whatever-123"
    }),
    "network"
  );
});

test("sign-in falls back to invalid credentials for a body-less 401", async () => {
  const { fetch } = stubFetch(() => new Response(null, { status: 401 }));
  await expectFailure(
    createBetterAuthClient({ fetch }).signIn({
      email: "person@example.test",
      password: "whatever-123"
    }),
    "INVALID_EMAIL_OR_PASSWORD",
    401
  );
});

async function expectResetFailure(
  promise: Promise<unknown>,
  code: PasswordResetErrorCode,
  status?: number
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(PasswordResetFailure);
  const failure = caught as PasswordResetFailure;
  expect(failure.code).toBe(code);
  if (status === undefined) {
    expect(failure.status).toBeUndefined();
  } else {
    expect(failure.status).toBe(status);
  }
}

test("request-password-reset posts only the address, with no caller-supplied URL", async () => {
  const { calls, fetch } = stubFetch(() =>
    json({ status: true, message: "If this email exists in our system, check your email" })
  );

  await createPasswordResetClient({ fetch }).requestPasswordReset({
    email: "person@example.test"
  });

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("/api/auth/request-password-reset");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  // The token is in the address bar while the flow is open, so the call must
  // not put it in a Referer.
  expect(calls[0]?.init.referrerPolicy).toBe("no-referrer");
  // The service builds the reset link on its own web origin, so there is no
  // redirectTo to validate and the token never travels through a caller URL.
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ email: "person@example.test" });
});

test("request-password-reset treats any 2xx as sent, whatever the body says", async () => {
  for (const body of [{ status: true }, {}, null, "ok"]) {
    const { fetch } = stubFetch(() =>
      body === "ok" ? new Response("ok", { status: 200 }) : json(body)
    );
    await createPasswordResetClient({ fetch }).requestPasswordReset({
      email: "person@example.test"
    });
  }
});

test("reset-password posts the new password and the token", async () => {
  const { calls, fetch } = stubFetch(() => json({ status: true }));

  await createPasswordResetClient({ fetch }).resetPassword({
    token: "token-123",
    newPassword: "a-long-enough-password"
  });

  expect(calls[0]?.url).toBe("/api/auth/reset-password");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(calls[0]?.init.referrerPolicy).toBe("no-referrer");
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
    newPassword: "a-long-enough-password",
    token: "token-123"
  });
});

test("a 429 on either reset call maps to the shared rate-limit code", async () => {
  for (const call of ["request", "reset"] as const) {
    const { fetch } = stubFetch(() => new Response("slow down", { status: 429 }));
    const client = createPasswordResetClient({ fetch });

    await expectResetFailure(
      call === "request"
        ? client.requestPasswordReset({ email: "person@example.test" })
        : client.resetPassword({ token: "token-123", newPassword: "a-long-enough-password" }),
      "RATE_LIMITED",
      429
    );
  }
});

test("reset errors map only allowlisted codes and never echo backend text", async () => {
  const leaked = "Key (email)=(person@example.test) already exists";
  const cases = [
    ["INVALID_TOKEN", "INVALID_TOKEN", 400],
    ["PASSWORD_TOO_SHORT", "PASSWORD_TOO_SHORT", 400],
    ["RESET_PASSWORD_DISABLED", "RESET_PASSWORD_DISABLED", 400],
    ["TOO_MANY_REQUESTS", "RATE_LIMITED", 400]
  ] as const;

  for (const [code, expected, status] of cases) {
    const { fetch } = stubFetch(() => json({ code, message: leaked }, status));
    await expectResetFailure(
      createPasswordResetClient({ fetch }).resetPassword({
        token: "token-123",
        newPassword: "a-long-enough-password"
      }),
      expected,
      status
    );
  }

  const invented = stubFetch(() => json({ code: leaked, message: leaked }, 400));
  let caught: unknown;
  try {
    await createPasswordResetClient({ fetch: invented.fetch }).resetPassword({
      token: "token-123",
      newPassword: "a-long-enough-password"
    });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(PasswordResetFailure);
  const failure = caught as PasswordResetFailure;
  expect(failure.code).toBe("unknown");
  expect(failure.message).toBe("Could not reset the password. Try again.");
  expect(failure.message).not.toContain("someone@example.test");
  expect(failure.message).not.toContain("Key (email)");
});

test("a thrown reset fetch is a network failure with no status", async () => {
  const { fetch } = stubFetch(() => {
    throw new TypeError("offline");
  });

  await expectResetFailure(
    createPasswordResetClient({ fetch }).requestPasswordReset({ email: "person@example.test" }),
    "network"
  );
});

test("the shared reset copy is the existing sign-in copy", () => {
  expect(safePasswordResetMessage("RATE_LIMITED")).toBe(safeAuthMessage("RATE_LIMITED"));
  expect(safePasswordResetMessage("PASSWORD_TOO_SHORT")).toBe(
    safeAuthMessage("PASSWORD_TOO_SHORT")
  );
  expect(safePasswordResetMessage("network")).toBe(safeAuthMessage("network"));
  expect(safePasswordResetMessage("backend invented code")).toBe(
    "Could not reset the password. Try again."
  );
});
