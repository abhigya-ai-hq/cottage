/**
 * Push registration, foreground suppression, and deep-link routing.
 *
 * Framework-free service with injectable HTTP, token provider, native bridge,
 * store, and focus source. No token, bearer credential, or response body is
 * ever logged.
 */

import type { TokenProvider } from "@/ports/auth";
import type { PlatformRealm } from "@/platform/platform";
import { createPushTokenApi, type PushTokenApi } from "./api";
import {
  isValidDeviceId,
  isValidPushToken,
  parseConversationDeepLink,
  parsePushNotificationData,
  parsePushTarget
} from "./deepLink";
import { createMemoryPushStore } from "./store";
import type {
  PushNativeBridge,
  PushNotificationTarget,
  PushPermissionResult,
  PushPlatform,
  PushRegistration,
  PushRegistrationStore,
  PushServiceOptions,
  PushTokenResult
} from "./types";

export type PushAuthState = "unknown" | "signed-in" | "signed-out";

export interface PushRegistrationOutcome {
  readonly action: "registered" | "unchanged" | "skipped";
  readonly reason?: string;
}

export interface PushNotificationOutcome {
  readonly suppressBanner: boolean;
  readonly routed: boolean;
  readonly conversationId: string | null;
}

function isMobileRealm(realm: PlatformRealm): realm is PushPlatform {
  return realm === "ios" || realm === "android";
}

function defaultFetch(): NonNullable<PushServiceOptions["fetch"]> {
  return async (input, init) => {
    const response = await fetch(input, init);
    return { ok: response.ok, status: response.status };
  };
}

export class PushRegistrationService {
  private readonly realm: PlatformRealm;
  private readonly tokenProvider: TokenProvider;
  private readonly bridge: PushNativeBridge | undefined;
  private readonly store: PushRegistrationStore;
  private readonly api: PushTokenApi;
  private readonly appFocus: PushServiceOptions["appFocus"];
  private readonly getDeviceId: (() => string | null) | undefined;
  private readonly openConversation: PushServiceOptions["openConversation"];
  private readonly onInAppNotification: ((target: PushNotificationTarget) => void) | undefined;

  private readonly queue: Array<() => Promise<void>> = [];
  private draining = false;
  private authState: PushAuthState = "unknown";
  private seenSignedIn = false;
  private revoked = false;
  private foreground = true;
  private pendingTarget: string | null = null;
  private started = false;
  private stops: Array<() => void> = [];

  constructor(options: PushServiceOptions) {
    this.realm = options.realm;
    this.tokenProvider = options.tokenProvider;
    this.bridge = options.bridge;
    this.store = options.store ?? createMemoryPushStore();
    this.appFocus = options.appFocus;
    this.getDeviceId = options.getDeviceId;
    this.openConversation = options.openConversation;
    this.onInAppNotification = options.onInAppNotification;
    this.api = createPushTokenApi({
      url: options.pushTokenUrl,
      tokenProvider: this.tokenProvider,
      fetchImpl: options.fetch ?? defaultFetch()
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.queue.push(async () => {
        try {
          await task();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      if (!this.draining) void this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      for (let next = this.queue.shift(); next !== undefined; next = this.queue.shift()) {
        await next();
      }
    } finally {
      this.draining = false;
    }
  }

  private platform(): PushPlatform | null {
    return isMobileRealm(this.realm) ? this.realm : null;
  }

  private deviceId(): string | null {
    const value = this.getDeviceId?.() ?? null;
    return isValidDeviceId(value) ? value : null;
  }

  /** Starts native event subscriptions, focus watch, and cold-start target drain. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.bridge !== undefined) {
      if (this.bridge.subscribeNotification !== undefined) {
        try {
          const stop = await this.bridge.subscribeNotification((event) => {
            this.handleIncomingNotification(event.data);
          });
          this.stops.push(stop);
        } catch {
          // Missing native event support is a no-op.
        }
      }
      if (this.bridge.subscribeNotificationTap !== undefined) {
        try {
          const stop = await this.bridge.subscribeNotificationTap((payload) => {
            this.handleNotificationTap(payload);
          });
          this.stops.push(stop);
        } catch {
          // Missing tap events is a no-op.
        }
      }
      if (this.bridge.subscribeTokenRefresh !== undefined) {
        try {
          const stop = await this.bridge.subscribeTokenRefresh((token) => {
            void this.rotateToken(token).catch(() => {});
          });
          this.stops.push(stop);
        } catch {
          // Missing token refresh events is a no-op.
        }
      }
    }
    if (this.appFocus !== undefined) {
      try {
        const stop = await this.appFocus.watch((focused) => {
          this.setForeground(focused);
        });
        this.stops.push(stop);
      } catch {
        // Focus observation is best-effort; foreground defaults to active.
      }
    }
    if (this.bridge?.takeLaunchTarget !== undefined) {
      try {
        const target = await this.bridge.takeLaunchTarget();
        if (target !== null && target !== undefined) this.handleNotificationTap(target);
      } catch {
        // No cold-start target.
      }
    }
  }

  /** Stops subscriptions and focus watchers. Does not unregister the device. */
  stop(): void {
    const stops = this.stops;
    this.stops = [];
    this.started = false;
    for (const stop of stops) {
      try {
        stop();
      } catch {
        // Ignore teardown failures.
      }
    }
  }

  /** Updates focus state and mirrors it to the native side for banner suppression. */
  setForeground(active: boolean): void {
    this.foreground = active;
    if (this.bridge?.setForeground !== undefined) {
      void this.bridge.setForeground(active).catch(() => {});
    }
  }

  /**
   * Auth lifecycle. Signing out deletes only a registration this runtime saw
   * become signed in, so a cold-start loading state never deletes a valid row
   * before auth restores.
   */
  setAuthState(state: PushAuthState): Promise<void> {
    return this.enqueue(async () => {
      this.authState = state;
      if (state === "signed-in") {
        this.seenSignedIn = true;
        this.flushPendingTarget();
        await this.registerInternal();
        return;
      }
      if (state === "signed-out" && this.seenSignedIn) {
        this.seenSignedIn = false;
        await this.unregisterInternal();
      }
    });
  }

  setRevoked(revoked: boolean): Promise<void> {
    this.revoked = revoked;
    if (!revoked) return Promise.resolve();
    this.pendingTarget = null;
    return this.enqueue(async () => {
      await this.unregisterInternal();
    });
  }

  register(): Promise<PushRegistrationOutcome> {
    let outcome: PushRegistrationOutcome = { action: "skipped" };
    return this.enqueue(async () => {
      outcome = await this.registerInternal();
    }).then(() => outcome);
  }

  unregister(): Promise<void> {
    return this.enqueue(async () => {
      await this.unregisterInternal();
    });
  }

  refreshToken(): Promise<PushRegistrationOutcome> {
    let outcome: PushRegistrationOutcome = { action: "skipped" };
    return this.enqueue(async () => {
      if (this.authState !== "signed-in" || this.revoked) return;
      const platform = this.platform();
      if (platform === null || this.bridge === undefined) return;
      const result = await this.bridge.getToken(platform);
      if (!this.tokenAcquired(result)) return;
      const token = result.token;
      if (!isValidPushToken(token)) return;
      const deviceId = this.store.read()?.deviceId ?? this.deviceId();
      if (!isValidDeviceId(deviceId)) return;
      outcome = await this.applyTokenInternal({ deviceId, platform, token });
    }).then(() => outcome);
  }

  rotateToken(nextToken: string): Promise<PushRegistrationOutcome> {
    let outcome: PushRegistrationOutcome = { action: "skipped", reason: "invalid_token" };
    return this.enqueue(async () => {
      if (!isValidPushToken(nextToken)) return;
      if (this.authState !== "signed-in" || this.revoked) return;
      const platform = this.platform();
      if (platform === null) return;
      const deviceId = this.store.read()?.deviceId ?? this.deviceId();
      if (!isValidDeviceId(deviceId)) return;
      outcome = await this.applyTokenInternal({ deviceId, platform, token: nextToken });
    }).then(() => outcome);
  }

  private tokenAcquired(result: PushTokenResult): result is PushTokenResult & { token: string } {
    return result.status === "ok" && isValidPushToken(result.token);
  }

  private async registerInternal(): Promise<PushRegistrationOutcome> {
    this.flushPendingTarget();
    if (this.authState !== "signed-in") return { action: "skipped", reason: "signed-out" };
    if (this.revoked) return { action: "skipped", reason: "revoked" };
    const platform = this.platform();
    if (platform === null || this.bridge === undefined) {
      return { action: "skipped", reason: "unsupported_platform" };
    }
    const deviceId = this.deviceId();
    if (deviceId === null) return { action: "skipped", reason: "device_not_ready" };
    const permission: PushPermissionResult = await this.bridge.requestPermission();
    if (permission.status !== "granted") {
      return { action: "skipped", reason: permission.status };
    }
    const result = await this.bridge.getToken(platform);
    if (!this.tokenAcquired(result)) {
      return { action: "skipped", reason: result.status };
    }
    return this.applyTokenInternal({ deviceId, platform, token: result.token });
  }

  private async applyTokenInternal(next: PushRegistration): Promise<PushRegistrationOutcome> {
    const stored = this.store.read();
    if (
      stored !== null &&
      stored.deviceId === next.deviceId &&
      stored.platform === next.platform &&
      stored.token === next.token
    ) {
      return { action: "unchanged" };
    }
    if (stored !== null) {
      // Rotation or device change: delete the old row before storing the new.
      await this.api.deleteToken(stored);
      this.store.clear();
    }
    await this.api.postToken(next);
    this.store.write(next);
    return { action: "registered" };
  }

  private async unregisterInternal(): Promise<void> {
    const stored = this.store.read();
    if (stored === null) return;
    await this.api.deleteToken(stored);
    this.store.clear();
  }

  /**
   * Handles an incoming notification delivery. While the app is foreground the
   * banner is suppressed and no route runs; the in-app handler still sees the
   * validated target so it can update state.
   */
  handleIncomingNotification(
    data: unknown,
    options: { readonly foreground?: boolean } = {}
  ): PushNotificationOutcome {
    const active = options.foreground ?? this.foreground;
    const target = parsePushNotificationData(data);
    if (active) {
      if (target !== null) this.onInAppNotification?.(target);
      return {
        suppressBanner: true,
        routed: false,
        conversationId: target?.conversationId ?? null
      };
    }
    return {
      suppressBanner: false,
      routed: false,
      conversationId: target?.conversationId ?? null
    };
  }

  /** Handles a notification tap payload (object data or a deep-link URL). */
  handleNotificationTap(payload: unknown): boolean {
    const target = parsePushTarget(payload);
    if (target === null) return false;
    return this.routeTarget(target.conversationId);
  }

  /** Handles a warm `ai.cottage.app://chat/<id>` deep link. */
  handleDeepLink(url: string): boolean {
    const target = parseConversationDeepLink(url);
    if (target === null) return false;
    return this.routeTarget(target.conversationId);
  }

  /** Opens the stashed target once auth and a navigation opener are ready. */
  flushPendingTarget(): boolean {
    if (this.authState !== "signed-in") return false;
    const target = this.pendingTarget;
    if (target === null) return false;
    if (this.openConversation === undefined) return false;
    try {
      const accepted = this.openConversation(target);
      if (accepted === false) return false;
    } catch {
      return false;
    }
    this.pendingTarget = null;
    return true;
  }

  pendingConversationId(): string | null {
    return this.pendingTarget;
  }

  private routeTarget(conversationId: string): boolean {
    if (this.authState !== "signed-in") {
      this.pendingTarget = conversationId;
      return false;
    }
    this.pendingTarget = conversationId;
    return this.flushPendingTarget();
  }
}

export function createPushRegistrationService(
  options: PushServiceOptions
): PushRegistrationService {
  return new PushRegistrationService(options);
}
