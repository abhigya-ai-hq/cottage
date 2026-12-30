/**
 * Which screen the entry mounts.
 *
 * M1 is the only product path. A build that opts out of M1, or that cannot
 * reach its proxy, renders a fail-closed screen instead of a chat: there is no
 * second application to fall back to.
 */

export type EntryDecision =
  | "retired-oauth"
  | "unsupported"
  | "native-unsupported"
  | "m1"
  | "m1-native"
  | "m1-proxy-error";

export function selectEntry(input: {
  /** `VITE_M1_ENABLED`; a build may ship with the chat switched off. */
  m1Enabled: boolean;
  /** True when the sealed inference proxy is configured for this build. */
  proxyReady: boolean;
  retiredOAuth: boolean;
  /** True in the Tauri shell, where the web same-origin cookie gate cannot work. */
  native: boolean;
  /**
   * True when this native platform has a secure, fail-closed session store.
   * Sign-in must not start where secure storage is unavailable.
   */
  nativeSecureStorage: boolean;
}): EntryDecision {
  if (input.retiredOAuth) return "retired-oauth";
  if (!input.m1Enabled) return "unsupported";
  if (input.native) {
    // Web M1 auth depends on a first-party HttpOnly cookie at /api/auth,
    // which a tauri:// origin cannot satisfy. Native M1 uses the Rust device
    // grant instead.
    if (!input.nativeSecureStorage) return "native-unsupported";
    return input.proxyReady ? "m1-native" : "m1-proxy-error";
  }
  return input.proxyReady ? "m1" : "m1-proxy-error";
}
