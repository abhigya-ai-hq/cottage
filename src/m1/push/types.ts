/**
 * Shared push-registration types.
 *
 * A device push token is an opaque OS-issued address for this installation.
 * It is sent to the push service with the account's bearer token and kept only
 * in the local registration store so it can be deleted on sign-out, device
 * revocation, or token rotation. It is never logged.
 */

import type { AppFocusSource } from "@/adapters/native/m1AppFocus";
import type { TokenProvider } from "@/ports/auth";
import type { PlatformRealm } from "@/platform/platform";

export type PushPlatform = "ios" | "android";

export type PushPermissionStatus =
  | "granted"
  | "denied"
  | "not_determined"
  | "unsupported"
  | "unavailable";

export interface PushRegistration {
  readonly deviceId: string;
  readonly platform: PushPlatform;
  readonly token: string;
}

export interface PushPermissionResult {
  readonly status: PushPermissionStatus;
  readonly reason?: string;
}

export interface PushTokenResult {
  readonly status: "ok" | "denied" | "unsupported" | "unavailable";
  readonly token?: string;
  readonly reason?: string;
}

export interface PushNotificationTarget {
  readonly route: "chat";
  readonly conversationId: string;
  readonly event?: string;
}

export interface PushLaunchTarget {
  readonly route: "chat";
  readonly conversationId: string;
}

export interface PushNotificationEvent {
  readonly data: unknown;
}

/**
 * Native bridge used by the framework-free push service. The Tauri adapter
 * maps these methods to Rust commands and events; tests inject a fake.
 */
export interface PushNativeBridge {
  requestPermission(): Promise<PushPermissionResult>;
  getToken(platform: PushPlatform): Promise<PushTokenResult>;
  setForeground?(active: boolean): Promise<void>;
  takeLaunchTarget?(): Promise<unknown>;
  subscribeNotification?(handler: (event: PushNotificationEvent) => void): Promise<() => void>;
  subscribeNotificationTap?(handler: (payload: unknown) => void): Promise<() => void>;
  subscribeTokenRefresh?(handler: (token: string) => void): Promise<() => void>;
}

export interface PushRegistrationStore {
  read(): PushRegistration | null;
  write(registration: PushRegistration): void;
  clear(): void;
}

export interface PushHttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
}

export type PushFetch = (
  input: string,
  init: {
    method: "POST" | "DELETE";
    headers: Record<string, string>;
    body: string;
  }
) => Promise<PushHttpResponseLike>;

export interface PushServiceOptions {
  readonly realm: PlatformRealm;
  readonly pushTokenUrl: string;
  readonly tokenProvider: TokenProvider;
  readonly bridge?: PushNativeBridge;
  readonly store?: PushRegistrationStore;
  readonly fetch?: PushFetch;
  readonly appFocus?: AppFocusSource;
  readonly getDeviceId?: () => string | null;
  readonly openConversation?: (conversationId: string) => boolean | void;
  readonly onInAppNotification?: (target: PushNotificationTarget) => void;
}
