/**
 * Push service origin resolution.
 *
 * `VITE_PUSH_URL` is the optional push service origin (or base path). When
 * absent the client uses the same-origin path `/push/token`; on native the
 * relative path is anchored at the app origin through the existing service URL
 * helper, because the Tauri webview origin is not the service origin.
 */

import { joinOriginPath, resolveServiceUrl } from "../nativeUrls";

const env = (import.meta as ImportMeta & { readonly env?: Record<string, string | undefined> }).env;

export const PUSH_TOKEN_PATH = "/push/token";

/** Build-time push origin, trimmed. Empty means same-origin. */
export function configuredPushUrl(): string {
  return env?.VITE_PUSH_URL?.trim() ?? "";
}

/** Resolves the complete `POST/DELETE /push/token` URL. */
export function resolvePushTokenUrl(options: {
  readonly configuredOrigin: string;
  readonly appOrigin: string;
  readonly native: boolean;
}): string {
  const origin = options.configuredOrigin.trim();
  const joined = joinOriginPath(origin, PUSH_TOKEN_PATH);
  return resolveServiceUrl(joined, options.appOrigin, options.native);
}
