/**
 * Tauri native bridge for mobile push.
 *
 * Commands are registered in `src-tauri/src/lib.rs` and implemented in
 * `src-tauri/src/push.rs`. Desktop and web never call them; a build without
 * native APNs/FCM plumbing returns `unsupported` or `unavailable` and the
 * service treats that as a no-op. A token is only ever accepted when the
 * native side returned a real non-empty value; nothing is fabricated here.
 */

import { defaultInvoke, type Invoke } from "@/platform/invoke";
import { isValidPushToken } from "./deepLink";
import type {
  PushNativeBridge,
  PushPermissionResult,
  PushPermissionStatus,
  PushPlatform,
  PushTokenResult
} from "./types";

export const PUSH_NOTIFICATION_EVENT = "push://notification";
export const PUSH_NOTIFICATION_TAP_EVENT = "push://notification-tapped";
export const PUSH_TOKEN_REFRESH_EVENT = "push://token-refresh";
export const DEEP_LINK_EVENT = "deep-link-received";

export interface TauriEventListen {
  (event: string, handler: (event: { readonly payload: unknown }) => void): Promise<() => void>;
}

export interface TauriPushBridgeDeps {
  readonly invoke: Invoke;
  readonly listen?: TauriEventListen;
}

const PERMISSION_STATUSES: readonly PushPermissionStatus[] = [
  "granted",
  "denied",
  "not_determined",
  "unsupported",
  "unavailable"
];

function parsePermission(value: unknown): PushPermissionResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { status: "unavailable" };
  }
  const record = value as Record<string, unknown>;
  const status = PERMISSION_STATUSES.includes(record.status as PushPermissionStatus)
    ? (record.status as PushPermissionStatus)
    : "unavailable";
  return typeof record.reason === "string" ? { status, reason: record.reason } : { status };
}

function parseToken(value: unknown): PushTokenResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { status: "unavailable" };
  }
  const record = value as Record<string, unknown>;
  if (record.status === "ok" && isValidPushToken(record.token)) {
    return { status: "ok", token: record.token };
  }
  if (record.status === "ok") {
    // Never accept an empty or malformed token as a usable credential.
    return { status: "unavailable", reason: "invalid_token" };
  }
  const status =
    record.status === "denied" || record.status === "unsupported" || record.status === "unavailable"
      ? record.status
      : "unavailable";
  return typeof record.reason === "string" ? { status, reason: record.reason } : { status };
}

function defaultListen(): TauriEventListen | undefined {
  return async (event, handler) => {
    const { listen } = await import("@tauri-apps/api/event");
    return listen(event, (payload) => handler({ payload: payload.payload }));
  };
}

export function createTauriPushBridge(deps: TauriPushBridgeDeps): PushNativeBridge {
  const listen = deps.listen ?? defaultListen();
  return {
    async requestPermission(): Promise<PushPermissionResult> {
      try {
        return parsePermission(await deps.invoke("push_request_permission", {}));
      } catch {
        return { status: "unavailable" };
      }
    },
    async getToken(platform: PushPlatform): Promise<PushTokenResult> {
      try {
        return parseToken(await deps.invoke("push_get_token", { platform }));
      } catch {
        return { status: "unavailable" };
      }
    },
    async setForeground(active: boolean): Promise<void> {
      try {
        await deps.invoke("push_set_foreground", { foreground: active });
      } catch {
        // Foreground tracking is best-effort; the JS service still suppresses.
      }
    },
    async takeLaunchTarget(): Promise<unknown> {
      try {
        return await deps.invoke("push_take_launch_target", {});
      } catch {
        return null;
      }
    },
    async subscribeNotification(handler): Promise<() => void> {
      if (listen === undefined) return () => {};
      try {
        return await listen(PUSH_NOTIFICATION_EVENT, ({ payload }) => {
          if (payload !== null && typeof payload === "object" && "data" in payload) {
            handler({ data: (payload as { data: unknown }).data });
            return;
          }
          handler({ data: payload });
        });
      } catch {
        return () => {};
      }
    },
    async subscribeNotificationTap(handler): Promise<() => void> {
      if (listen === undefined) return () => {};
      const stops: Array<() => void> = [];
      try {
        stops.push(await listen(PUSH_NOTIFICATION_TAP_EVENT, ({ payload }) => handler(payload)));
      } catch {
        // A platform without the tap event can still deliver deep links.
      }
      try {
        stops.push(await listen(DEEP_LINK_EVENT, ({ payload }) => handler(payload)));
      } catch {
        // Deep-link listening is optional for the bridge.
      }
      return () => {
        for (const stop of stops) stop();
      };
    },
    async subscribeTokenRefresh(handler): Promise<() => void> {
      if (listen === undefined) return () => {};
      try {
        return await listen(PUSH_TOKEN_REFRESH_EVENT, ({ payload }) => {
          if (typeof payload === "string") {
            handler(payload);
            return;
          }
          if (
            payload !== null &&
            typeof payload === "object" &&
            "token" in payload &&
            typeof (payload as { token: unknown }).token === "string"
          ) {
            handler((payload as { token: string }).token);
          }
        });
      } catch {
        return () => {};
      }
    }
  };
}

/** No-op bridge for desktop, web, and tests that are not mobile. */
export function createUnsupportedPushBridge(): PushNativeBridge {
  return {
    async requestPermission() {
      return { status: "unsupported", reason: "mobile_only" };
    },
    async getToken() {
      return { status: "unsupported", reason: "mobile_only" };
    },
    async setForeground() {},
    async takeLaunchTarget() {
      return null;
    },
    async subscribeNotification() {
      return () => {};
    },
    async subscribeNotificationTap() {
      return () => {};
    },
    async subscribeTokenRefresh() {
      return () => {};
    }
  };
}

export function createDefaultTauriPushBridge(): PushNativeBridge {
  return createTauriPushBridge({ invoke: defaultInvoke });
}
