import { expect, test } from "bun:test";
import { createMemoryPushStore } from "./store";
import { createPushRegistrationService } from "./service";
import { PushShellController } from "./shell";
import type { PushFetch, PushNativeBridge } from "./types";

function recorder() {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const fetchImpl: PushFetch = async (_url, init) => {
    calls.push({ method: init.method, body: JSON.parse(init.body) as Record<string, unknown> });
    return { ok: true, status: 200 };
  };
  return { calls, fetchImpl };
}

function bridge(token: string): PushNativeBridge {
  return {
    async requestPermission() {
      return { status: "granted" };
    },
    async getToken() {
      return { status: "ok", token };
    }
  };
}

test("shell wires sign-in to registration, sign-out to deletion, and revocation to cleanup", async () => {
  const { calls, fetchImpl } = recorder();
  const store = createMemoryPushStore();
  let deviceId: string | null = null;
  const service = createPushRegistrationService({
    realm: "ios",
    pushTokenUrl: "https://push.example/push/token",
    tokenProvider: async () => "jwt",
    bridge: bridge("token-1"),
    store,
    fetch: fetchImpl,
    getDeviceId: () => deviceId
  });
  const controller = new PushShellController(service);

  // Auth restored but device credentials are not ready yet: no HTTP.
  await controller.update({ authUserId: "user-1", removed: false, deviceId: null });
  expect(calls).toEqual([]);

  deviceId = "device-1";
  await controller.update({ authUserId: "user-1", removed: false, deviceId });
  expect(calls.map((call) => call.method)).toEqual(["POST"]);
  expect(store.read()?.token).toBe("token-1");

  // Repeat signed-in snapshot does not resubmit an unchanged token.
  await controller.update({ authUserId: "user-1", removed: false, deviceId });
  expect(calls.map((call) => call.method)).toEqual(["POST"]);

  await controller.update({ authUserId: null, removed: false, deviceId });
  expect(calls.map((call) => call.method)).toEqual(["POST", "DELETE"]);
  expect(store.read()).toBeNull();

  // Sign back in, then the device is revoked: delete and do not re-register.
  await controller.update({ authUserId: "user-1", removed: false, deviceId });
  await controller.update({ authUserId: "user-1", removed: true, deviceId });
  expect(calls.map((call) => call.method)).toEqual(["POST", "DELETE", "POST", "DELETE"]);
  expect(store.read()).toBeNull();
});

test("shell ignores a sign-out snapshot before sign-in (cold start)", async () => {
  const { calls, fetchImpl } = recorder();
  const store = createMemoryPushStore();
  const service = createPushRegistrationService({
    realm: "android",
    pushTokenUrl: "https://push.example/push/token",
    tokenProvider: async () => "jwt",
    bridge: bridge("token-2"),
    store,
    fetch: fetchImpl,
    getDeviceId: () => "device-2"
  });
  const controller = new PushShellController(service);
  await controller.update({ authUserId: null, removed: false, deviceId: "device-2" });
  expect(calls).toEqual([]);
  expect(store.read()).toBeNull();
});
