/// <reference types="vite/client" />

/** True only for a build made with COTTAGE_RELEASE_BUILD=1. */
declare const __COTTAGE_RELEASE_BUILD__: boolean;

/** True only for a Tauri build; selects native release-floor ownership. */
declare const __COTTAGE_TAURI_BUILD__: boolean;

interface ImportMetaEnv {
  readonly VITE_APP_ORIGIN?: string;
  readonly VITE_APP_VARIANT?: string;
  readonly VITE_MARKETING_ORIGIN?: string;

  /** Same-origin auth base for the web M1 sign-in gate. */
  readonly VITE_AUTH_BASE_URL?: string;

  /** M1 chat. Unset or `true`/`1` enables it; anything else fails closed. */
  readonly VITE_M1_ENABLED?: string;
  readonly VITE_M1_MODEL?: string;
  readonly VITE_M1_MAX_OUTPUT_TOKENS?: string;
  readonly VITE_M1_CHAT_TIMEOUT_MS?: string;
  readonly VITE_MODEL?: string;
  readonly VITE_DEV_MODEL_OVERRIDE?: string;

  /** Blind inference proxy. Verification never passes through it. */
  readonly VITE_PROXY_URL?: string;
  /** Build-time dev attestation Ed25519 root (base64 or base64url, 32 bytes). */
  readonly VITE_COTTAGE_DEV_ROOT?: string;
  /** Native shell PCR environment: production unless set to development. */
  readonly VITE_COTTAGE_PCR_ENVIRONMENT?: string;
  /** Envelope service list (older builds) and its single-value fallback. */
  readonly VITE_PROXY_URLS?: string;
  readonly VITE_ENVELOPE_URLS?: string;
  readonly VITE_ENVELOPE_URL?: string;

  readonly VITE_RELAY_WS_URLS?: string;
  readonly VITE_RELAY_WS_URL?: string;
  readonly VITE_RELAY_HTTP_URLS?: string;
  readonly VITE_RELAY_HTTP_URL?: string;
  readonly VITE_RELAY_PASS_URL?: string;
  readonly VITE_RELAY_DEV_TOKEN?: string;
  readonly VITE_RELAY_DEV_PASS_JSON?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
