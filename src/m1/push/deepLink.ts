/**
 * Push deep links and notification data parsing.
 *
 * The app already registers the custom scheme `ai.cottage.app` for auth
 * callbacks. Push taps reuse that scheme with host `chat`:
 *
 *   ai.cottage.app://chat/<conversationId>
 *
 * The same target may arrive as generic notification data:
 * `{ "route": "chat", "conversationId": "...", "event": "reply_done" }`.
 * Both shapes are validated strictly here and in `src-tauri/src/push.rs`.
 */

import type { PushLaunchTarget, PushNotificationTarget } from "./types";

export const PUSH_DEEP_LINK_SCHEME = "ai.cottage.app";
export const PUSH_DEEP_LINK_PREFIX = `${PUSH_DEEP_LINK_SCHEME}://chat/`;
export const PUSH_CONVERSATION_ROUTE = "chat";
export const MAX_DEVICE_ID_LENGTH = 100;
export const MAX_CONVERSATION_ID_LENGTH = 200;
export const MAX_PUSH_TOKEN_LENGTH = 4096;

export const PUSH_EVENTS = [
  "reply_done",
  "approval_needed",
  "run_failed",
  "device_offline"
] as const;

const CONVERSATION_ID_RE = /^[A-Za-z0-9._~:+\-=]+$/;

/** Shared id rule for conversation deep links and notification payloads. */
export function isValidConversationId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_CONVERSATION_ID_LENGTH &&
    CONVERSATION_ID_RE.test(value)
  );
}

export function isValidDeviceId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= MAX_DEVICE_ID_LENGTH;
}

export function isValidPushToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= MAX_PUSH_TOKEN_LENGTH;
}

/**
 * Parses `ai.cottage.app://chat/<conversationId>` and returns the target, or
 * null for every other link. Queries, fragments, credentials, ports, extra
 * path segments, whitespace, and blank ids are all rejected.
 */
export function parseConversationDeepLink(url: string): PushLaunchTarget | null {
  if (typeof url !== "string" || !url.startsWith(PUSH_DEEP_LINK_PREFIX)) return null;
  const conversationId = url.slice(PUSH_DEEP_LINK_PREFIX.length);
  if (!isValidConversationId(conversationId)) return null;
  return { route: PUSH_CONVERSATION_ROUTE, conversationId };
}

export function buildConversationDeepLink(conversationId: string): string {
  if (!isValidConversationId(conversationId)) {
    throw new Error("Invalid conversation id");
  }
  return `${PUSH_DEEP_LINK_PREFIX}${conversationId}`;
}

/**
 * Parses notification data into a chat tap target. The payload is generic:
 * `route` must be `chat`, `conversationId` must be valid, and an optional
 * `event` must be one of the fixed push events.
 */
export function parsePushNotificationData(data: unknown): PushNotificationTarget | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.route !== PUSH_CONVERSATION_ROUTE) return null;
  if (!isValidConversationId(record.conversationId)) return null;
  const event = record.event;
  if (event !== undefined && event !== null) {
    if (typeof event !== "string" || !(PUSH_EVENTS as readonly string[]).includes(event)) {
      return null;
    }
    return { route: PUSH_CONVERSATION_ROUTE, conversationId: record.conversationId, event };
  }
  return { route: PUSH_CONVERSATION_ROUTE, conversationId: record.conversationId };
}

/** Accepts either a chat deep link string or notification data object. */
export function parsePushTarget(payload: unknown): PushLaunchTarget | null {
  if (typeof payload === "string") {
    const fromLink = parseConversationDeepLink(payload);
    if (fromLink !== null) return fromLink;
    const trimmed = payload.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        return parsePushNotificationData(JSON.parse(trimmed));
      } catch {
        return null;
      }
    }
    return null;
  }
  const fromData = parsePushNotificationData(payload);
  return fromData === null ? null : { route: "chat", conversationId: fromData.conversationId };
}
