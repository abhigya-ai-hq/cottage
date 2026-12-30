import { expect, test } from "bun:test";
import {
  createNativePasswordSignIn,
  isInvalidNativeCredentials,
  NativePasswordFailure,
  type NativePasswordFailureCode
} from "./m1PasswordSignIn";

type ScriptStep = { command: string; reply?: unknown; error?: unknown };

function invokeScript(script: ScriptStep[]) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  let index = 0;
  const invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push(args === undefined ? { command } : { command, args });
    const step = script[index];
    index += 1;
    if (step === undefined || step.command !== command) {
      throw new Error(`unexpected command ${command}`);
    }
    if (step.error !== undefined) throw step.error;
    return step.reply as T;
  };
  return { invoke, calls };
}

test("beginAttempt returns the Rust epoch it was given", async () => {
  const { invoke, calls } = invokeScript([{ command: "m1_auth_begin_attempt", reply: 7 }]);
  const port = createNativePasswordSignIn(invoke);

  expect(await port.beginAttempt()).toBe(7);
  expect(calls).toEqual([{ command: "m1_auth_begin_attempt" }]);
});

test("sign-in carries the attempt epoch and reads the session", async () => {
  const { invoke, calls } = invokeScript([
    { command: "m1_auth_begin_attempt", reply: 3 },
    { command: "m1_password_sign_in", reply: { userId: "user-1", entitled: true } }
  ]);
  const port = createNativePasswordSignIn(invoke);

  const attempt = await port.beginAttempt();
  const session = await port.signIn("person@example.test", "correct horse battery", attempt);

  expect(session).toEqual({ userId: "user-1", entitled: true });
  expect(calls).toEqual([
    { command: "m1_auth_begin_attempt" },
    {
      command: "m1_password_sign_in",
      args: { email: "person@example.test", password: "correct horse battery", attempt: 3 }
    }
  ]);
});

test("sign-up reports a session or the verification state", async () => {
  const session = createNativePasswordSignIn(
    invokeScript([
      {
        command: "m1_password_sign_up",
        reply: { kind: "session", session: { userId: "user-1", entitled: false } }
      }
    ]).invoke
  );
  expect(await session.signUp("person@example.test", "correct horse battery", "Person", 1)).toEqual(
    {
      kind: "session",
      session: { userId: "user-1", entitled: false }
    }
  );

  const verification = createNativePasswordSignIn(
    invokeScript([{ command: "m1_password_sign_up", reply: { kind: "verificationRequired" } }])
      .invoke
  );
  expect(
    await verification.signUp("person@example.test", "correct horse battery", "Person", 2)
  ).toEqual({ kind: "verification-required" });
});

test("every stable Rust code maps to its fixed copy", async () => {
  const cases: [string, NativePasswordFailureCode][] = [
    ["invalid", "invalid"],
    ["invalid-credentials", "invalid-credentials"],
    ["email-unverified", "email-unverified"],
    ["email-in-use", "email-in-use"],
    ["password-too-short", "password-too-short"],
    ["rate-limited", "rate-limited"],
    ["cancelled", "cancelled"],
    ["storage", "storage"],
    ["storage-unavailable", "storage-unavailable"],
    ["unavailable", "unavailable"]
  ];

  for (const [thrown, expected] of cases) {
    const port = createNativePasswordSignIn(
      invokeScript([{ command: "m1_password_sign_in", error: thrown }]).invoke
    );
    try {
      await port.signIn("person@example.test", "correct horse battery", 1);
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(NativePasswordFailure);
      const failure = error as NativePasswordFailure;
      expect(failure.code).toBe(expected);
      expect(failure.message).not.toBe(thrown);
    }
  }
});

test("email-in-use copy never confirms the address is registered", async () => {
  const failure = new NativePasswordFailure("email-in-use");
  expect(failure.message.toLowerCase()).not.toContain("exists");
  expect(failure.message.toLowerCase()).not.toContain("already");
});

test("password reset posts only the address and stores nothing", async () => {
  const { invoke, calls } = invokeScript([{ command: "m1_password_request_reset", reply: null }]);
  const port = createNativePasswordSignIn(invoke);

  await port.requestPasswordReset("person@example.test");
  expect(calls).toEqual([
    { command: "m1_password_request_reset", args: { email: "person@example.test" } }
  ]);
});

test("password reset maps rate limits and transport failures", async () => {
  const throttled = createNativePasswordSignIn(
    invokeScript([{ command: "m1_password_request_reset", error: "rate-limited" }]).invoke
  );
  await expect(throttled.requestPasswordReset("person@example.test")).rejects.toMatchObject({
    code: "rate-limited"
  });

  const offline = createNativePasswordSignIn(
    invokeScript([{ command: "m1_password_request_reset", error: "unavailable" }]).invoke
  );
  await expect(offline.requestPasswordReset("person@example.test")).rejects.toMatchObject({
    code: "unavailable"
  });
});

test("a malformed reply and an unknown rejection use the generic copy", async () => {
  const rejected = createNativePasswordSignIn(
    invokeScript([{ command: "m1_password_sign_in", error: { detail: "backend text" } }]).invoke
  );
  await expect(
    rejected.signIn("person@example.test", "correct horse battery", 1)
  ).rejects.toBeInstanceOf(NativePasswordFailure);

  const malformed = createNativePasswordSignIn(
    invokeScript([{ command: "m1_password_sign_up", reply: { kind: "unexpected" } }]).invoke
  );
  await expect(
    malformed.signUp("person@example.test", "correct horse battery", "Person", 1)
  ).rejects.toThrow("Sign-in failed. Try again.");
});

test("a non-numeric epoch is refused as unknown", async () => {
  const port = createNativePasswordSignIn(
    invokeScript([{ command: "m1_auth_begin_attempt", reply: "3" }]).invoke
  );
  await expect(port.beginAttempt()).rejects.toMatchObject({ code: "unknown" });
});

test("isInvalidNativeCredentials accepts only the native credential code", () => {
  expect(isInvalidNativeCredentials(new NativePasswordFailure("invalid-credentials"))).toBe(true);
  expect(isInvalidNativeCredentials(new NativePasswordFailure("unavailable"))).toBe(false);
  expect(isInvalidNativeCredentials(new Error("invalid-credentials"))).toBe(false);
  expect(isInvalidNativeCredentials(null)).toBe(false);
});
