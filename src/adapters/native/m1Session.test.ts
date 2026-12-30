import { expect, test } from "bun:test";
import { AuthFailure, type SignInInput, type SignUpInput } from "@/ports/auth";
import {
  createNativeAuthPort,
  nativeAuthFailure,
  parseNativeSession,
  parseNativeToken,
  type NativeInvoke
} from "./m1Session";

type FakeCall = { command: string; args?: Record<string, unknown> };

function fakeInvoke(
  results: Record<string, unknown | (() => Promise<unknown>)>,
  calls: FakeCall[] = []
): NativeInvoke {
  return async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push(args === undefined ? { command } : { command, args });
    const result = results[command];
    if (result instanceof Error) throw result;
    if (typeof result === "function") return (await result()) as T;
    return result as T;
  };
}

test("getSession maps a native session and a signed-out null", async () => {
  const calls: FakeCall[] = [];
  const auth = createNativeAuthPort(
    fakeInvoke(
      {
        m1_session: { userId: "user-1", entitled: true }
      },
      calls
    )
  );
  expect(await auth.getSession()).toEqual({ userId: "user-1", entitled: true });
  expect(calls).toEqual([{ command: "m1_session" }]);

  const signedOut = createNativeAuthPort(fakeInvoke({ m1_session: null }));
  expect(await signedOut.getSession()).toBeNull();
});

test("a native session carries the display identity the service supplied", async () => {
  const auth = createNativeAuthPort(
    fakeInvoke({
      m1_session: {
        userId: "user-1",
        entitled: true,
        email: "person@example.test",
        image: "https://lh3.googleusercontent.com/a/photo"
      }
    })
  );

  expect(await auth.getSession()).toEqual({
    userId: "user-1",
    entitled: true,
    email: "person@example.test",
    image: "https://lh3.googleusercontent.com/a/photo"
  });
});

test("a native session drops identity fields the shell did not supply", () => {
  expect(parseNativeSession({ userId: "user-1", entitled: true, email: "  " })).toEqual({
    userId: "user-1",
    entitled: true
  });
  expect(
    parseNativeSession({ userId: "user-1", entitled: true, image: "http://example.test/a.png" })
  ).toEqual({ userId: "user-1", entitled: true });
  expect(
    parseNativeSession({
      userId: "user-1",
      entitled: true,
      image: `https://example.test/${"a".repeat(2048)}`
    })
  ).toEqual({ userId: "user-1", entitled: true });
});

const ENTITLEMENT_TOKEN = `${Buffer.from(
  JSON.stringify({ sub: "user-1", exp: 4102444800, scope: "chat" })
).toString("base64url")}.c2lnbmF0dXJl`;

test("mintToken returns only the two-part entitlement token and never a session payload", async () => {
  const calls: FakeCall[] = [];
  const auth = createNativeAuthPort(
    fakeInvoke(
      {
        m1_token: { token: ENTITLEMENT_TOKEN }
      },
      calls
    )
  );
  expect(await auth.mintToken()).toBe(ENTITLEMENT_TOKEN);
  expect(ENTITLEMENT_TOKEN.split(".")).toHaveLength(2);
  expect(calls).toEqual([{ command: "m1_token" }]);
});

const CONTROL_JWT = `${Buffer.from(
  JSON.stringify({ alg: "EdDSA" })
).toString("base64url")}.${Buffer.from(
  JSON.stringify({ sub: "user-1", exp: 4102444800, entitled: true })
).toString("base64url")}.c2lnbmF0dXJl`;

test("mintControlToken invokes m1_control_token and returns only the three-part JWT", async () => {
  const calls: FakeCall[] = [];
  const auth = createNativeAuthPort(
    fakeInvoke({ m1_control_token: { token: CONTROL_JWT } }, calls)
  );
  expect(await auth.mintControlToken?.()).toBe(CONTROL_JWT);
  expect(CONTROL_JWT.split(".")).toHaveLength(3);
  expect(calls).toEqual([{ command: "m1_control_token" }]);

  for (const payload of [{ token: "" }, {}, null, { token: 42 }, { access_token: "wrong" }]) {
    const malformed = createNativeAuthPort(fakeInvoke({ m1_control_token: payload }));
    await expect(malformed.mintControlToken?.()).rejects.toBeInstanceOf(AuthFailure);
  }
});

test("control token failures map signed-out and unavailable without echoing the rejection", async () => {
  const signedOut = createNativeAuthPort(
    fakeInvoke({ m1_control_token: () => Promise.reject("signed-out") })
  );
  await expect(signedOut.mintControlToken?.()).rejects.toMatchObject({
    code: "unknown",
    status: 401
  });

  const unavailable = createNativeAuthPort(
    fakeInvoke({ m1_control_token: () => Promise.reject("unavailable") })
  );
  await expect(unavailable.mintControlToken?.()).rejects.toMatchObject({
    code: "auth_unavailable",
    status: 503
  });
});

test("signOut invokes the native command", async () => {
  const calls: FakeCall[] = [];
  const auth = createNativeAuthPort(fakeInvoke({ m1_sign_out: undefined }, calls));
  await auth.signOut();
  expect(calls).toEqual([{ command: "m1_sign_out" }]);
});

test("signed-out invoke failures become a 401 without echoing the rejection", async () => {
  const auth = createNativeAuthPort(
    fakeInvoke({
      m1_token: () => Promise.reject("signed-out")
    })
  );
  let failure: unknown;
  try {
    await auth.mintToken();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(AuthFailure);
  expect((failure as AuthFailure).status).toBe(401);
  expect((failure as AuthFailure).message).not.toContain("signed-out");
});

test("unavailable and unknown invoke failures stay on fixed copy", () => {
  for (const raw of ["server said secret-token", "ambiguous-error"]) {
    const failure = nativeAuthFailure(raw);
    expect(failure).toBeInstanceOf(AuthFailure);
    expect(failure.message).not.toContain(raw);
  }
  expect(nativeAuthFailure("unavailable").code).toBe("auth_unavailable");
  expect(nativeAuthFailure("unavailable").status).toBe(503);
  expect(nativeAuthFailure("entitlement").code).toBe("entitlement");
  expect(nativeAuthFailure("entitlement").status).toBe(402);
  for (const raw of ["storage", "storage-unavailable"]) {
    const failure = nativeAuthFailure(raw);
    expect(failure.code).toBe("SECURE_STORAGE_UNAVAILABLE");
    expect(failure.message).toBe("Secure sign-in storage is unavailable on this device.");
  }
});

test("malformed native payloads fail closed", () => {
  expect(() => parseNativeSession({ userId: "", entitled: true })).toThrow(AuthFailure);
  expect(() => parseNativeSession("not-an-object")).toThrow(AuthFailure);
  expect(() => parseNativeToken({ token: "" })).toThrow(AuthFailure);
  expect(() => parseNativeToken({ access_token: "wrong-field" })).toThrow(AuthFailure);
});

test("password sign-in and sign-up are unavailable in native mode", async () => {
  const auth = createNativeAuthPort(fakeInvoke({}));
  const signIn: SignInInput = { email: "person@example.test", password: "secret" };
  const signUp: SignUpInput = { email: "person@example.test", password: "secret", name: "P" };
  await expect(auth.signIn(signIn)).rejects.toBeInstanceOf(AuthFailure);
  await expect(auth.signUp(signUp)).rejects.toBeInstanceOf(AuthFailure);
});

test("verification resend posts the address through the shell", async () => {
  const calls: FakeCall[] = [];
  const auth = createNativeAuthPort(
    fakeInvoke({ m1_password_resend_verification: undefined }, calls)
  );

  await auth.sendVerificationEmail({ email: "person@example.test" });
  expect(calls).toEqual([
    { command: "m1_password_resend_verification", args: { email: "person@example.test" } }
  ]);
});

test("verification resend maps its codes to inbox copy", async () => {
  const cases: [string, string, string][] = [
    ["rate-limited", "RATE_LIMITED", "Too many attempts. Wait a moment and try again."],
    [
      "unavailable",
      "SEND_VERIFICATION_UNAVAILABLE",
      "Could not send the email. Check your connection and try again."
    ],
    [
      "network",
      "SEND_VERIFICATION_UNAVAILABLE",
      "Could not send the email. Check your connection and try again."
    ],
    ["invalid", "SEND_VERIFICATION_FAILED", "We couldn't send that email. Try again."],
    ["reauth-required", "SEND_VERIFICATION_FAILED", "We couldn't send that email. Try again."],
    [
      "backend said person@example.test",
      "SEND_VERIFICATION_FAILED",
      "We couldn't send that email. Try again."
    ]
  ];

  for (const [thrown, expected, message] of cases) {
    const auth = createNativeAuthPort(
      fakeInvoke({ m1_password_resend_verification: () => Promise.reject(thrown) })
    );
    try {
      await auth.sendVerificationEmail({ email: "person@example.test" });
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AuthFailure);
      const failure = error as AuthFailure;
      expect(failure.code).toBe(expected as AuthFailure["code"]);
      expect(failure.message).toBe(message);
      // The inbox card never shows the sign-in noun or backend text.
      expect(failure.message).not.toContain("Sign-in failed");
      expect(failure.message).not.toContain(thrown);
      expect(failure.message).not.toContain("person@example.test");
    }
  }
});

test("only a transport failure is marked transient for the offline cache", async () => {
  const network = nativeAuthFailure("network");
  expect(network).toBeInstanceOf(AuthFailure);
  expect(network.code).toBe("network");

  // A non-success HTTP status and an unreadable response are server verdicts,
  // not a lost path; neither may open a cached identity.
  for (const code of ["unavailable", "invalid-response", "state"]) {
    const failure = nativeAuthFailure(code);
    expect(failure.code).not.toBe("network");
  }

  const signedOut = nativeAuthFailure("signed-out");
  expect(signedOut.status).toBe(401);
});
