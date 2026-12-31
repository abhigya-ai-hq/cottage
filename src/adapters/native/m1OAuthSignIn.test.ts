import { expect, test } from "bun:test";
import {
  createNativeOAuthSignIn,
  NativeOAuthFailure,
  type NativeOAuthFailureCode
} from "./m1OAuthSignIn";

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

const CALLBACK = "ai.cottage.app://auth/callback?grant=opaque-grant";

test("begin returns only the start URL", async () => {
  const { invoke, calls } = invokeScript([
    {
      command: "m1_oauth_begin",
      reply: {
        url: "https://app.cottage.abhigya.ai/api/auth/native/start?challenge=c&client=cottage-app"
      }
    }
  ]);
  const port = createNativeOAuthSignIn(invoke);

  expect(await port.begin()).toBe(
    "https://app.cottage.abhigya.ai/api/auth/native/start?challenge=c&client=cottage-app"
  );
  expect(calls).toEqual([{ command: "m1_oauth_begin" }]);
});

test("claim sends the callback URL and reads the stored session", async () => {
  const { invoke, calls } = invokeScript([
    { command: "m1_oauth_claim", reply: { userId: "user-1", entitled: true } }
  ]);
  const port = createNativeOAuthSignIn(invoke);

  expect(await port.claim(CALLBACK)).toEqual({ userId: "user-1", entitled: true });
  expect(calls).toEqual([{ command: "m1_oauth_claim", args: { callbackUrl: CALLBACK } }]);
});

test("every stable Rust code maps to its fixed copy", async () => {
  const cases: [string, NativeOAuthFailureCode][] = [
    ["denied", "denied"],
    ["access_denied", "denied"],
    ["expired", "expired"],
    ["cancelled", "cancelled"],
    ["rate-limited", "rate-limited"],
    ["state", "state"],
    ["storage", "storage"],
    ["storage-unavailable", "storage-unavailable"],
    ["unavailable", "unavailable"],
    ["account_not_linked", "link-failed"],
    ["unable_to_link_account", "link-failed"],
    ["account_already_linked_to_different_user", "link-failed"],
    ["email_does_not_match", "link-failed"],
    ["email_not_found", "link-failed"],
    ["email_not_verified", "link-failed"],
    ["signup_disabled", "link-failed"],
    ["state_mismatch", "retry"],
    ["no_code", "retry"],
    ["no_callback_url", "retry"],
    ["invalid_code", "retry"],
    ["issuer_mismatch", "retry"],
    ["nonce_binding_missing", "retry"],
    ["unable_to_get_user_info", "retry"],
    ["unable_to_create_user", "retry"],
    ["unable_to_create_session", "retry"],
    ["unable_to_update_account", "retry"],
    ["oauth_provider_not_found", "retry"],
    ["internal_server_error", "unknown"]
  ];

  for (const [thrown, expected] of cases) {
    const port = createNativeOAuthSignIn(
      invokeScript([{ command: "m1_oauth_claim", error: thrown }]).invoke
    );
    try {
      await port.claim(CALLBACK);
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(NativeOAuthFailure);
      const failure = error as NativeOAuthFailure;
      expect(failure.code).toBe(expected);
      expect(failure.message).not.toBe(thrown);
    }
  }
});

test("linking, retry, and cancellation each keep their own copy", async () => {
  const copy: [string, string][] = [
    [
      "account_already_linked_to_different_user",
      "This Google account can't be linked to that Cottage account. Sign in with your password, or use the Google account you signed up with."
    ],
    ["unable_to_create_session", "Google sign-in didn't finish. Try again."],
    ["access_denied", "Google sign-in was cancelled."],
    ["rate-limited", "Too many attempts. Wait a moment and try again."],
    ["expired", "That sign-in link expired. Try again."]
  ];

  for (const [thrown, message] of copy) {
    const port = createNativeOAuthSignIn(
      invokeScript([{ command: "m1_oauth_claim", error: thrown }]).invoke
    );
    await expect(port.claim(CALLBACK)).rejects.toMatchObject({ message });
  }
});

test("a denied callback carries the cancellation copy, not backend text", async () => {
  const port = createNativeOAuthSignIn(
    invokeScript([{ command: "m1_oauth_claim", error: "denied" }]).invoke
  );
  await expect(port.claim(CALLBACK)).rejects.toMatchObject({
    code: "denied",
    message: "Google sign-in was cancelled."
  });
});

test("a malformed reply and an unknown rejection use the generic copy", async () => {
  const rejected = createNativeOAuthSignIn(
    invokeScript([{ command: "m1_oauth_claim", error: { detail: "backend text" } }]).invoke
  );
  await expect(portClaim(rejected)).rejects.toMatchObject({ code: "unknown" });

  const malformed = createNativeOAuthSignIn(
    invokeScript([{ command: "m1_oauth_claim", reply: { token: "never-crosses-ipc" } }]).invoke
  );
  await expect(portClaim(malformed)).rejects.toThrow("Sign-in failed. Try again.");

  const begin = createNativeOAuthSignIn(
    invokeScript([{ command: "m1_oauth_begin", reply: { url: "" } }]).invoke
  );
  await expect(begin.begin()).rejects.toMatchObject({ code: "unknown" });
});

test("open presents the shell-held start URL without taking a URL", async () => {
  const { invoke, calls } = invokeScript([{ command: "m1_oauth_open", reply: null }]);
  const port = createNativeOAuthSignIn(invoke);

  expect(await port.open()).toBe(true);
  // No URL crosses IPC: the shell.opens exactly the URL it generated.
  expect(calls).toEqual([{ command: "m1_oauth_open" }]);
});

test("open reports a missing native surface so the caller can fall back", async () => {
  const port = createNativeOAuthSignIn(
    invokeScript([{ command: "m1_oauth_open", error: "unsupported" }]).invoke
  );
  expect(await port.open()).toBe(false);
});

test("open never falls back for any other failure", async () => {
  for (const [thrown, expected] of [
    ["cancelled", "cancelled"],
    ["unavailable", "unavailable"],
    ["invalid", "unknown"]
  ] as const) {
    const port = createNativeOAuthSignIn(
      invokeScript([{ command: "m1_oauth_open", error: thrown }]).invoke
    );
    await expect(port.open()).rejects.toMatchObject({ code: expected });
  }
});

test("cancel clears the shell attempt and needs no arguments", async () => {
  const { invoke, calls } = invokeScript([{ command: "m1_oauth_cancel", reply: null }]);
  const port = createNativeOAuthSignIn(invoke);

  await port.cancel();
  expect(calls).toEqual([{ command: "m1_oauth_cancel" }]);
});

function portClaim(port: ReturnType<typeof createNativeOAuthSignIn>): Promise<unknown> {
  return port.claim(CALLBACK);
}
