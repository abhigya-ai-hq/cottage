import { expect, test } from "bun:test";
import { createNativeDeviceSignIn, NativeDeviceFailure } from "./m1DeviceSignIn";
import type { NativeInvoke } from "./m1Session";

type FakeCall = { command: string };

function fakeInvoke(
  results: Record<string, unknown | (() => Promise<unknown>)>,
  calls: FakeCall[] = []
): NativeInvoke {
  return async <T>(command: string): Promise<T> => {
    calls.push({ command });
    const result = results[command];
    if (typeof result === "function") return (await result()) as T;
    return result as T;
  };
}

const BEGIN = {
  userCode: "ABCD-EFGH",
  verificationUri: "https://app.cottage.abhigya.ai/device",
  expiresIn: 600,
  interval: 5
};

test("begin returns the code, then open hands off the verification page", async () => {
  const calls: FakeCall[] = [];
  const opened: string[] = [];
  const signIn = createNativeDeviceSignIn(
    fakeInvoke(
      { m1_device_begin: BEGIN, m1_device_wait: { userId: "user-1", entitled: true } },
      calls
    ),
    async (url) => {
      opened.push(url);
    }
  );

  const begin = await signIn.begin();
  expect(begin).toEqual(BEGIN);
  expect(opened).toEqual([]);
  await signIn.open(begin);
  expect(calls).toEqual([{ command: "m1_device_begin" }]);
  expect(opened).toEqual(["https://app.cottage.abhigya.ai/device"]);
});

test("wait returns the approved account", async () => {
  const calls: FakeCall[] = [];
  const signIn = createNativeDeviceSignIn(
    fakeInvoke(
      {
        m1_device_begin: BEGIN,
        m1_device_wait: { userId: "user-1", entitled: false }
      },
      calls
    ),
    async () => {}
  );
  await signIn.begin();
  expect(await signIn.wait()).toEqual({ userId: "user-1", entitled: false });
  expect(calls).toEqual([{ command: "m1_device_begin" }, { command: "m1_device_wait" }]);
});

test("cancel invokes the Rust cancellation flag", async () => {
  const calls: FakeCall[] = [];
  const signIn = createNativeDeviceSignIn(
    fakeInvoke({ m1_device_cancel: undefined }, calls),
    async () => {}
  );
  await signIn.cancel();
  expect(calls).toEqual([{ command: "m1_device_cancel" }]);
});

test("a failed opener leaves the user code available", async () => {
  const signIn = createNativeDeviceSignIn(fakeInvoke({ m1_device_begin: BEGIN }), async () => {
    throw new Error("no browser");
  });
  const begin = await signIn.begin();
  await signIn.open(begin);
  expect(begin).toEqual(BEGIN);
});

test("Rust device errors map to fixed-copy failures", async () => {
  for (const [code, expected] of [
    ["denied", "denied"],
    ["expired", "expired"],
    ["cancelled", "cancelled"],
    ["not-pending", "cancelled"],
    ["signed-out", "signed-out"],
    ["unavailable", "unavailable"],
    ["storage", "storage"],
    ["invalid-response", "unknown"]
  ] as const) {
    const signIn = createNativeDeviceSignIn(
      fakeInvoke({ m1_device_wait: () => Promise.reject(code) }),
      async () => {}
    );
    let failure: unknown;
    try {
      await signIn.wait();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(NativeDeviceFailure);
    expect((failure as NativeDeviceFailure).code).toBe(expected);
    expect((failure as NativeDeviceFailure).message).not.toBe(code);
  }
});

test("storage failures keep the fixed secure-storage copy", () => {
  const failure = new NativeDeviceFailure("storage");
  expect(failure.code).toBe("storage");
  expect(failure.message).toBe("Secure sign-in storage is unavailable on this device.");
});

test("malformed begin and wait payloads fail closed", async () => {
  const badBegin = createNativeDeviceSignIn(
    fakeInvoke({
      m1_device_begin: { ...BEGIN, userCode: "" }
    }),
    async () => {}
  );
  await expect(badBegin.begin()).rejects.toBeInstanceOf(NativeDeviceFailure);

  const badWait = createNativeDeviceSignIn(
    fakeInvoke({ m1_device_wait: { userId: "" } }),
    async () => {}
  );
  await expect(badWait.wait()).rejects.toBeInstanceOf(NativeDeviceFailure);
});
