import { expect, test } from "bun:test";
import type { AppFocusSource } from "@/adapters/native/m1AppFocus";
import {
  clearQueuedConversationOpener,
  hasQueuedConversationOpener,
  registerConversationOpener,
  requestConversationOpener
} from "./conversationEntry";
import { PushRegistrationService } from "./service";
import { createLocalPushStore, createMemoryPushStore, PUSH_STORAGE_KEY } from "./store";
import type { PushFetch, PushNativeBridge, PushPermissionStatus, PushTokenResult } from "./types";

interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

function recorder(status = 200) {
  const calls: FetchCall[] = [];
  const fetchImpl: PushFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      authorization: init.headers.Authorization,
      body: JSON.parse(init.body) as Record<string, unknown>
    });
    return { ok: status >= 200 && status < 300, status };
  };
  return { calls, fetchImpl };
}

function fakeBridge(
  options: {
    permission?: PushPermissionStatus;
    token?: PushTokenResult;
    launchTarget?: unknown;
    focusWatches?: Array<(focused: boolean) => void>;
  } = {}
) {
  let tokenResult: PushTokenResult = options.token ?? { status: "ok", token: "apns-token-1" };
  const foregroundCalls: boolean[] = [];
  let notificationHandler: ((event: { data: unknown }) => void) | null = null;
  let tapHandler: ((payload: unknown) => void) | null = null;
  let tokenRefreshHandler: ((token: string) => void) | null = null;
  let pendingLaunch = options.launchTarget ?? null;
  let takeCalls = 0;
  const permission = options.permission ?? "granted";
  const bridge: PushNativeBridge = {
    async requestPermission() {
      return { status: permission };
    },
    async getToken() {
      return tokenResult;
    },
    async setForeground(active) {
      foregroundCalls.push(active);
    },
    async takeLaunchTarget() {
      takeCalls += 1;
      const target = pendingLaunch;
      pendingLaunch = null;
      return target;
    },
    async subscribeNotification(handler) {
      notificationHandler = handler;
      return () => {
        notificationHandler = null;
      };
    },
    async subscribeNotificationTap(handler) {
      tapHandler = handler;
      return () => {
        tapHandler = null;
      };
    },
    async subscribeTokenRefresh(handler) {
      tokenRefreshHandler = handler;
      return () => {
        tokenRefreshHandler = null;
      };
    }
  };
  return {
    bridge,
    foregroundCalls,
    setToken(next: PushTokenResult) {
      tokenResult = next;
    },
    takeCalls: () => takeCalls,
    emitNotification(data: unknown) {
      notificationHandler?.({ data });
    },
    emitTap(payload: unknown) {
      tapHandler?.(payload);
    },
    emitTokenRefresh(token: string) {
      tokenRefreshHandler?.(token);
    }
  };
}

function focusSource(onWatch?: (handler: (focused: boolean) => void) => void): AppFocusSource {
  return {
    async watch(next) {
      onWatch?.(next);
      return () => {};
    }
  };
}

const TOKEN_PROVIDER = async () => "bearer.jwt.value";
const DEVICE = "device-1";

function service(
  options: {
    realm?: "ios" | "android" | "desktop" | "web";
    bridge?: PushNativeBridge;
    fetch?: PushFetch;
    store?: ReturnType<typeof createMemoryPushStore>;
    tokenProvider?: () => Promise<string>;
    openConversation?: (id: string) => boolean | void;
    appFocus?: AppFocusSource;
    onInAppNotification?: (target: { conversationId: string }) => void;
    deviceId?: string | null;
  } = {}
) {
  const store = options.store ?? createMemoryPushStore();
  const deviceId = options.deviceId === undefined ? DEVICE : options.deviceId;
  const instance = new PushRegistrationService({
    realm: options.realm ?? "ios",
    pushTokenUrl: "https://push.example/push/token",
    tokenProvider: options.tokenProvider ?? TOKEN_PROVIDER,
    ...(options.bridge === undefined ? {} : { bridge: options.bridge }),
    store,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.openConversation === undefined
      ? {}
      : { openConversation: options.openConversation }),
    ...(options.appFocus === undefined ? {} : { appFocus: options.appFocus }),
    ...(options.onInAppNotification === undefined
      ? {}
      : { onInAppNotification: options.onInAppNotification }),
    getDeviceId: () => deviceId
  });
  return { instance, store };
}

test("registration posts token with bearer auth and skips repeat starts", async () => {
  const { calls, fetchImpl } = recorder();
  const native = fakeBridge();
  const { instance, store } = service({ bridge: native.bridge, fetch: fetchImpl });

  await instance.setAuthState("signed-in");
  expect(calls).toEqual([
    {
      url: "https://push.example/push/token",
      method: "POST",
      authorization: "Bearer bearer.jwt.value",
      body: { deviceId: DEVICE, platform: "ios", token: "apns-token-1" }
    }
  ]);
  expect(store.read()).toEqual({
    deviceId: DEVICE,
    platform: "ios",
    token: "apns-token-1"
  });

  const restarted = service({ bridge: native.bridge, fetch: fetchImpl, store });
  await restarted.instance.setAuthState("signed-in");
  expect(calls).toHaveLength(1);
  expect(restarted.store.read()).toEqual(store.read());
});

test("sign-out deletes the stored token and repeats are idempotent", async () => {
  const { calls, fetchImpl } = recorder();
  const native = fakeBridge();
  const { instance, store } = service({
    realm: "android",
    bridge: native.bridge,
    fetch: fetchImpl
  });
  native.setToken({ status: "ok", token: "fcm-token-1" });

  // A cold sign-out before any observed sign-in must not delete anything.
  await instance.setAuthState("signed-out");
  expect(calls).toHaveLength(0);

  await instance.setAuthState("signed-in");
  await instance.setAuthState("signed-out");
  await instance.setAuthState("signed-out");

  expect(calls.map((call) => [call.method, call.body])).toEqual([
    ["POST", { deviceId: DEVICE, platform: "android", token: "fcm-token-1" }],
    ["DELETE", { deviceId: DEVICE, platform: "android", token: "fcm-token-1" }]
  ]);
  expect(calls[1]?.authorization).toBe("Bearer bearer.jwt.value");
  expect(store.read()).toBeNull();
});

test("device revocation deletes the registration and blocks re-registration", async () => {
  const { calls, fetchImpl } = recorder();
  const native = fakeBridge();
  const { instance, store } = service({ bridge: native.bridge, fetch: fetchImpl });

  await instance.setAuthState("signed-in");
  await instance.setRevoked(true);
  expect(calls.at(-1)?.method).toBe("DELETE");
  expect(store.read()).toBeNull();

  await instance.setAuthState("signed-in");
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);

  await instance.setRevoked(false);
  await instance.setAuthState("signed-in");
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
});

test("token rotation deletes the old token before posting the new one", async () => {
  const { calls, fetchImpl } = recorder();
  const native = fakeBridge();
  const { instance, store } = service({ bridge: native.bridge, fetch: fetchImpl });
  await instance.setAuthState("signed-in");

  await instance.rotateToken("apns-token-2");
  expect(calls.map((call) => [call.method, call.body.token])).toEqual([
    ["POST", "apns-token-1"],
    ["DELETE", "apns-token-1"],
    ["POST", "apns-token-2"]
  ]);
  expect(store.read()?.token).toBe("apns-token-2");

  // The bridge reports the rotated token: no extra requests.
  native.setToken({ status: "ok", token: "apns-token-2" });
  const outcome = await instance.refreshToken();
  expect(outcome.action).toBe("unchanged");
  expect(calls).toHaveLength(3);
});

test("bridge token refresh rotates the stored token", async () => {
  const { calls, fetchImpl } = recorder();
  const native = fakeBridge();
  const { instance } = service({ bridge: native.bridge, fetch: fetchImpl });
  await instance.setAuthState("signed-in");
  native.setToken({ status: "ok", token: "apns-token-9" });

  const outcome = await instance.refreshToken();
  expect(outcome.action).toBe("registered");
  expect(calls.map((call) => [call.method, call.body.token])).toEqual([
    ["POST", "apns-token-1"],
    ["DELETE", "apns-token-1"],
    ["POST", "apns-token-9"]
  ]);
});

test("desktop and web are no-ops without error or HTTP", async () => {
  for (const realm of ["desktop", "web"] as const) {
    const { calls, fetchImpl } = recorder();
    let permissionCalls = 0;
    const bridge: PushNativeBridge = {
      async requestPermission() {
        permissionCalls += 1;
        return { status: "granted" };
      },
      async getToken() {
        return { status: "ok", token: "should-not-use" };
      }
    };
    const { instance, store } = service({
      realm,
      bridge,
      fetch: fetchImpl,
      openConversation: () => true
    });
    await instance.setAuthState("signed-in");
    expect(calls).toHaveLength(0);
    expect(permissionCalls).toBe(0);
    expect(store.read()).toBeNull();
    expect((await instance.rotateToken("token-x")).action).toBe("skipped");
  }
});

test("unsupported, unavailable, denied permission, and missing tokens are no-ops", async () => {
  for (const permission of ["unsupported", "unavailable", "denied", "not_determined"] as const) {
    const { calls, fetchImpl } = recorder();
    const native = fakeBridge({ permission });
    const { instance, store } = service({ bridge: native.bridge, fetch: fetchImpl });
    await instance.setAuthState("signed-in");
    expect(calls).toHaveLength(0);
    expect(store.read()).toBeNull();
  }

  const naughty = fakeBridge();
  naughty.bridge.getToken = async () => ({ status: "ok", token: "" });
  const { calls, fetchImpl } = recorder();
  const { instance, store } = service({ bridge: naughty.bridge, fetch: fetchImpl });
  await instance.setAuthState("signed-in");
  expect(calls).toHaveLength(0);
  expect(store.read()).toBeNull();
});

test("HTTP failures reject with status only and do not log secrets", async () => {
  const { fetchImpl } = recorder(401);
  const native = fakeBridge();
  const { instance, store } = service({ bridge: native.bridge, fetch: fetchImpl });
  const logged: unknown[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => logged.push(args);
  console.error = (...args: unknown[]) => logged.push(args);
  try {
    let error: unknown;
    try {
      await instance.setAuthState("signed-in");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Push service request failed (401)");
    expect((error as Error).message).not.toContain("bearer");
    expect(logged).toEqual([]);
    expect(store.read()).toBeNull();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test("foreground notifications suppress the banner but update in-app state without routing", async () => {
  const { fetchImpl } = recorder();
  const native = fakeBridge();
  const inApp: Array<{ conversationId: string }> = [];
  const opened: string[] = [];
  const { instance } = service({
    bridge: native.bridge,
    fetch: fetchImpl,
    onInAppNotification: (target) => inApp.push({ conversationId: target.conversationId }),
    openConversation: (id) => {
      opened.push(id);
      return true;
    }
  });
  await instance.setAuthState("signed-in");
  const data = { route: "chat", conversationId: "conv-7", event: "reply_done" };

  const active = instance.handleIncomingNotification(data);
  expect(active).toEqual({ suppressBanner: true, routed: false, conversationId: "conv-7" });
  expect(inApp).toEqual([{ conversationId: "conv-7" }]);
  expect(opened).toEqual([]);

  instance.setForeground(false);
  const background = instance.handleIncomingNotification(data);
  expect(background).toEqual({ suppressBanner: false, routed: false, conversationId: "conv-7" });
  expect(inApp).toHaveLength(1);
  expect(opened).toEqual([]);
});

test("focus watcher drives foreground suppression and native state", async () => {
  const focus: { handler: ((focused: boolean) => void) | null } = { handler: null };
  const native = fakeBridge();
  const { instance } = service({
    bridge: native.bridge,
    appFocus: focusSource((handler) => {
      focus.handler = handler;
    })
  });
  await instance.start();
  expect(native.takeCalls()).toBe(1);
  focus.handler?.(false);
  expect(native.foregroundCalls.at(-1)).toBe(false);
  expect(
    instance.handleIncomingNotification({ route: "chat", conversationId: "c" }).suppressBanner
  ).toBe(false);
  focus.handler?.(true);
  expect(native.foregroundCalls.at(-1)).toBe(true);
  expect(
    instance.handleIncomingNotification({ route: "chat", conversationId: "c" }).suppressBanner
  ).toBe(true);
  instance.stop();
});

test("warm deep links and tap payloads open the conversation after sign-in", async () => {
  const opened: string[] = [];
  const { instance } = service({
    openConversation: (id) => {
      opened.push(id);
      return true;
    }
  });
  // Before sign-in the target is stashed and never opened.
  expect(instance.handleDeepLink("ai.cottage.app://chat/conv-1")).toBe(false);
  expect(instance.handleNotificationTap({ route: "chat", conversationId: "conv-2" })).toBe(false);
  expect(opened).toEqual([]);
  expect(instance.pendingConversationId()).toBe("conv-2");

  await instance.setAuthState("signed-in");
  expect(opened).toEqual(["conv-2"]);
  expect(instance.pendingConversationId()).toBeNull();

  expect(instance.handleDeepLink("ai.cottage.app://chat/conv-3")).toBe(true);
  expect(instance.handleNotificationTap("ai.cottage.app://chat/conv-4")).toBe(true);
  expect(instance.handleDeepLink("ai.cottage.app://auth/callback?grant=x")).toBe(false);
  expect(opened).toEqual(["conv-2", "conv-3", "conv-4"]);
});

test("cold-start launch target and native events route through the service", async () => {
  const opened: string[] = [];
  const { fetchImpl } = recorder();
  const native = fakeBridge({ launchTarget: { route: "chat", conversationId: "cold-1" } });
  const { instance } = service({
    bridge: native.bridge,
    fetch: fetchImpl,
    openConversation: (id) => {
      opened.push(id);
      return true;
    }
  });
  await instance.start();
  expect(opened).toEqual([]);
  await instance.setAuthState("signed-in");
  expect(opened).toEqual(["cold-1"]);

  native.emitTap("ai.cottage.app://chat/warm-1");
  native.emitTap({ route: "chat", conversationId: "warm-2", event: "reply_done" });
  expect(opened).toEqual(["cold-1", "warm-1", "warm-2"]);
  instance.stop();
});

test("a target stays pending if the opener refuses and flushes later", async () => {
  const opened: string[] = [];
  let accept = false;
  const { instance } = service({
    openConversation: (id) => {
      if (!accept) return false;
      opened.push(id);
      return true;
    }
  });
  await instance.setAuthState("signed-in");
  expect(instance.handleDeepLink("ai.cottage.app://chat/conv-8")).toBe(false);
  expect(opened).toEqual([]);
  accept = true;
  expect(instance.flushPendingTarget()).toBe(true);
  expect(opened).toEqual(["conv-8"]);
});

test("auth ordering: tokens are only posted when signed in and device ready", async () => {
  const { calls, fetchImpl } = recorder();
  const native = fakeBridge();
  const { instance } = service({ bridge: native.bridge, fetch: fetchImpl, deviceId: null });
  await instance.setAuthState("signed-in");
  expect(calls).toHaveLength(0);

  const ready = service({ bridge: native.bridge, fetch: fetchImpl, deviceId: DEVICE });
  await ready.instance.setAuthState("signed-in");
  expect(calls).toHaveLength(1);
});

test("local store ignores corrupted persisted JSON and clears registrations", () => {
  const writes: Record<string, string> = {};
  const storage = {
    getItem: (key: string) => writes[key] ?? null,
    setItem: (key: string, value: string) => {
      writes[key] = value;
    },
    removeItem: (key: string) => {
      delete writes[key];
    }
  };
  writes[PUSH_STORAGE_KEY] = "{not json";
  const store = createLocalPushStore(storage);
  expect(store.read()).toBeNull();

  store.write({ deviceId: DEVICE, platform: "ios", token: "token-1" });
  expect(store.read()).toEqual({ deviceId: DEVICE, platform: "ios", token: "token-1" });

  writes[PUSH_STORAGE_KEY] = JSON.stringify({ deviceId: "", platform: "ios", token: "token-1" });
  expect(store.read()).toBeNull();
  store.write({ deviceId: DEVICE, platform: "ios", token: "token-1" });
  store.clear();
  expect(store.read()).toBeNull();
});

test("token refresh events from the bridge rotate the stored token", async () => {
  const { calls, fetchImpl } = recorder();
  const native = fakeBridge();
  const { instance } = service({ bridge: native.bridge, fetch: fetchImpl });
  await instance.start();
  await instance.setAuthState("signed-in");

  native.setToken({ status: "ok", token: "apns-token-event" });
  native.emitTokenRefresh("apns-token-event");
  // Queue a no-op registration behind the refresh task to await its completion.
  await instance.register();
  expect(calls.map((call) => [call.method, call.body.token])).toEqual([
    ["POST", "apns-token-1"],
    ["DELETE", "apns-token-1"],
    ["POST", "apns-token-event"]
  ]);
  instance.stop();
});

test("warm tap after attach does not replay on the next service start", async () => {
  const { fetchImpl } = recorder();
  const opened: string[] = [];
  const native = fakeBridge({ launchTarget: { route: "chat", conversationId: "cold-1" } });
  const make = () =>
    service({
      bridge: native.bridge,
      fetch: fetchImpl,
      openConversation: (id) => {
        opened.push(id);
        return true;
      }
    }).instance;

  const first = make();
  await first.start();
  await first.setAuthState("signed-in");
  expect(opened).toEqual(["cold-1"]);
  native.emitTap("ai.cottage.app://chat/warm-1");
  expect(opened).toEqual(["cold-1", "warm-1"]);
  first.stop();

  const restarted = make();
  await restarted.start();
  await restarted.setAuthState("signed-in");
  expect(opened).toEqual(["cold-1", "warm-1"]);
  restarted.stop();
});

test("service target integrates with queued conversation opener before chat mounts", async () => {
  clearQueuedConversationOpener();
  const { fetchImpl } = recorder();
  const opened: string[] = [];
  const { instance } = service({
    bridge: fakeBridge().bridge,
    fetch: fetchImpl,
    openConversation: (id) => {
      // Mirrors M1App: hand the id to the conversation entry seam; delivery is
      // immediate when mounted or queued until the chat registers.
      requestConversationOpener(id);
      return true;
    }
  });
  await instance.setAuthState("signed-in");
  expect(instance.handleDeepLink("ai.cottage.app://chat/conv-q")).toBe(true);
  expect(opened).toEqual([]);
  expect(hasQueuedConversationOpener()).toBe(true);

  const stop = registerConversationOpener((id) => opened.push(id));
  expect(opened).toEqual(["conv-q"]);
  expect(hasQueuedConversationOpener()).toBe(false);
  stop();
});
