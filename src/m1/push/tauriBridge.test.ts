import { expect, test } from "bun:test";
import {
  createTauriPushBridge,
  DEEP_LINK_EVENT,
  PUSH_NOTIFICATION_EVENT,
  PUSH_NOTIFICATION_TAP_EVENT,
  PUSH_TOKEN_REFRESH_EVENT,
  type TauriEventListen
} from "./tauriBridge";

test("Tauri bridge maps commands and parses permission/token statuses", async () => {
  const invoked: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
  const bridge = createTauriPushBridge({
    async invoke(command, args) {
      invoked.push({ command, args: args as Record<string, unknown> | undefined });
      if (command === "push_request_permission") return { status: "granted" };
      if (command === "push_get_token") return { status: "ok", token: "real-token" };
      if (command === "push_take_launch_target") {
        return { route: "chat", conversationId: "conv-1" };
      }
      return null;
    }
  });
  expect(await bridge.requestPermission()).toEqual({ status: "granted" });
  expect(await bridge.getToken("ios")).toEqual({ status: "ok", token: "real-token" });
  expect(await bridge.takeLaunchTarget!()).toEqual({
    route: "chat",
    conversationId: "conv-1"
  });
  expect(invoked).toEqual([
    { command: "push_request_permission", args: {} },
    { command: "push_get_token", args: { platform: "ios" } },
    { command: "push_take_launch_target", args: {} }
  ]);
});

test("Tauri bridge never fabricates a token and normalizes missing data", async () => {
  const emptyToken = createTauriPushBridge({
    async invoke() {
      return { status: "ok", token: "" };
    }
  });
  expect(await emptyToken.getToken("android")).toEqual({
    status: "unavailable",
    reason: "invalid_token"
  });

  const unavailable = createTauriPushBridge({
    async invoke() {
      return { status: "unavailable", reason: "native_push_not_configured" };
    }
  });
  expect(await unavailable.requestPermission()).toEqual({
    status: "unavailable",
    reason: "native_push_not_configured"
  });
  expect(await unavailable.getToken("ios")).toEqual({
    status: "unavailable",
    reason: "native_push_not_configured"
  });

  const rejects = createTauriPushBridge({
    async invoke() {
      throw new Error("no command");
    }
  });
  expect(await rejects.requestPermission()).toEqual({ status: "unavailable" });
  expect(await rejects.getToken("ios")).toEqual({ status: "unavailable" });
  expect(await rejects.takeLaunchTarget!()).toBeNull();
});

test("Tauri bridge forwards native notification, tap, and deep-link events", async () => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const listen: TauriEventListen = async (event, handler) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  };
  const bridge = createTauriPushBridge({ invoke: async () => null, listen });
  const notifications: unknown[] = [];
  const taps: unknown[] = [];
  const refreshedTokens: string[] = [];
  const stopNotifications = await bridge.subscribeNotification!((event) =>
    notifications.push(event.data)
  );
  const stopTaps = await bridge.subscribeNotificationTap!((payload) => taps.push(payload));
  const stopRefresh = await bridge.subscribeTokenRefresh!((token) => refreshedTokens.push(token));
  expect([...listeners.keys()].sort()).toEqual(
    [
      PUSH_NOTIFICATION_EVENT,
      PUSH_NOTIFICATION_TAP_EVENT,
      PUSH_TOKEN_REFRESH_EVENT,
      DEEP_LINK_EVENT
    ].sort()
  );

  listeners.get(PUSH_NOTIFICATION_EVENT)!({
    payload: { route: "chat", conversationId: "conv-1" }
  });
  listeners.get(PUSH_NOTIFICATION_EVENT)!({
    payload: { data: { route: "chat", conversationId: "conv-2" } }
  });
  listeners.get(PUSH_NOTIFICATION_TAP_EVENT)!({
    payload: { route: "chat", conversationId: "conv-3" }
  });
  listeners.get(DEEP_LINK_EVENT)!({ payload: "ai.cottage.app://chat/conv-4" });
  listeners.get(PUSH_TOKEN_REFRESH_EVENT)!({ payload: "apns-token-2" });
  listeners.get(PUSH_TOKEN_REFRESH_EVENT)!({ payload: { token: "apns-token-3" } });

  expect(notifications).toEqual([
    { route: "chat", conversationId: "conv-1" },
    { route: "chat", conversationId: "conv-2" }
  ]);
  expect(taps).toEqual([
    { route: "chat", conversationId: "conv-3" },
    "ai.cottage.app://chat/conv-4"
  ]);
  expect(refreshedTokens).toEqual(["apns-token-2", "apns-token-3"]);

  stopNotifications();
  stopTaps();
  stopRefresh();
  expect(listeners.size).toBe(0);
});
