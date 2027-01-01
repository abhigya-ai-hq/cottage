/**
 * Same-origin client for the Google round trip the M1 gate starts.
 *
 * The flow is three hops, and only the first and last belong to this page:
 *
 *   1. `POST /api/auth/sign-in/social` answers with the provider's
 *      authorization URL as JSON (`{ url, redirect }`). This page navigates to
 *      that URL.
 *   2. The auth service handles `GET /api/auth/callback/google`, sets the
 *      HttpOnly session cookie, and redirects to the `callbackURL` we sent.
 *   3. The page loads again, reads the return leg from its own URL, and hands
 *      the outcome to the auth state machine.
 *
 * `callbackURL` is built from the current origin and path, never from a
 * configured host, so a preview deployment returns to itself and the cookie
 * stays first-party. It carries this client's round-trip nonce because the
 * provider's own `state` parameter is reserved: better-auth writes it itself
 * and rejects a caller-supplied value in `additionalParams` with a 400.
 *
 * Server-side, better-auth already binds the provider `state` to a cookie it
 * sets before the redirect and refuses a callback it did not issue. The nonce
 * here is the client half of the same idea: it ties the return leg to a flow
 * this tab started, so a page opened from someone else's link can never be
 * presented as "signed in with Google".
 *
 * ## Where the nonce lives
 *
 * `sessionStorage`, under `GOOGLE_STATE_STORAGE_KEY`. That is acceptable
 * because the value is a single-use random nonce, not a credential:
 *
 *   - It grants nothing on its own. The session is established by the HttpOnly
 *     cookie the auth service sets during the callback, which this page never
 *     reads and never stores.
 *   - It is tab-scoped, so one tab cannot complete a flow another tab started,
 *     and it dies with the tab instead of lingering in the browser profile.
 *   - It is removed on the first read, so a replayed return leg finds nothing.
 *   - `localStorage` would share the nonce across tabs and persist it; a cookie
 *     would make it an ambient credential the server sees on every request.
 *
 * The write is read back once, and an unavailable or silently dropping store
 * refuses to start the flow. The alternative is a redirect nobody can verify.
 */

import { configuredAuthBaseUrl, type AuthFetch } from "./http";
import { parseReferralCode, REFERRAL_PARAM } from "@/m1/referral/attribution";

/** The one provider this gate offers. */
export const GOOGLE_PROVIDER = "google";

/** Marks the return leg and carries the round-trip nonce. */
export const OAUTH_RETURN_PARAM = "oauth";

/** better-auth appends the outcome to the error callback URL under this name. */
export const OAUTH_ERROR_PARAM = "error";

/** The provider's "the user declined the consent screen" code. */
const ACCESS_DENIED = "access_denied";

/** Tab-scoped session-storage key for the round-trip nonce. */
export const GOOGLE_STATE_STORAGE_KEY = "cottage.m1.oauth.state.v1";

/**
 * The only failure copy Google sign-in can produce. A cancel has its own line
 * because the user chose it; every other outcome, including a service error, a
 * network fault and a refused return leg, reads the same. Nothing in it varies
 * with whether an account exists.
 */
export const SOCIAL_FAILED_MESSAGE = "Couldn't finish signing in with Google. Try again.";

/** The consent screen was dismissed or declined. */
export const SOCIAL_CANCELLED_MESSAGE = "Google sign-in was cancelled.";

/**
 * This deployment has no Google client. That is a configuration fact, not a
 * transient failure, so the gate says what to do instead of inviting a retry
 * that cannot work.
 */
export const SOCIAL_UNAVAILABLE_MESSAGE =
  "Google sign-in isn't available here. Use your email instead.";

/**
 * What the current URL says about a returning Google round trip.
 *
 * - `none` — this load is not a return leg.
 * - `completed` — the service set the session cookie and sent us back.
 * - `cancelled` — the user declined the consent screen.
 * - `failed` — the service reported an error; no session is expected.
 * - `rejected` — the nonce was missing or did not match. The return leg is not
 *   attributable to this tab and must not be accepted, even though the callback
 *   may already have set a cookie.
 */
export type GoogleReturn =
  | { readonly kind: "none" }
  | { readonly kind: "completed" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed" }
  | { readonly kind: "rejected" };

/** A round trip that could not be started. Carries no backend detail. */
export class SocialSignInFailure extends Error {
  constructor() {
    super(SOCIAL_FAILED_MESSAGE);
    this.name = "SocialSignInFailure";
  }
}

/**
 * The service has no Google provider configured (`404 PROVIDER_NOT_FOUND`).
 * Nothing about the user's account or network caused it, so it is not retried.
 */
export class SocialUnavailableFailure extends SocialSignInFailure {
  constructor() {
    super();
    this.name = "SocialUnavailableFailure";
    this.message = SOCIAL_UNAVAILABLE_MESSAGE;
  }
}

export interface GoogleSignInBeginOptions {
  /**
   * A validated referral code to carry on the return leg. It rides the
   * same-origin callback URL through the full-page round trip so module memory
   * does not have to survive the provider redirect.
   */
  readonly referralCode?: string;
}

export interface GoogleSignInPort {
  /**
   * Starts the round trip. Resolves after the page has been sent to the
   * provider, so a caller only needs to handle the throw.
   */
  begin(options?: GoogleSignInBeginOptions): Promise<void>;
}

export interface GoogleSignInClientOptions {
  /** Defaults to `VITE_AUTH_BASE_URL` or the same-origin `/api/auth`. */
  readonly baseUrl?: string;
  /** Injection point for tests; defaults to the page's fetch. */
  readonly fetch?: AuthFetch;
}

function stateStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    // A blocked or sandboxed store throws on property access.
    return null;
  }
}

/**
 * Stores the nonce and confirms the store kept it. A store that reports success
 * and drops the value would otherwise send the user through a flow whose return
 * leg can never be verified.
 */
function writeState(state: string): boolean {
  const storage = stateStorage();
  if (storage === null) return false;
  try {
    storage.setItem(GOOGLE_STATE_STORAGE_KEY, state);
    return storage.getItem(GOOGLE_STATE_STORAGE_KEY) === state;
  } catch {
    return false;
  }
}

function clearState(): void {
  const storage = stateStorage();
  if (storage === null) return;
  try {
    storage.removeItem(GOOGLE_STATE_STORAGE_KEY);
  } catch {
    // A nonce this page cannot remove can never match a future return leg.
  }
}

/** Reads and removes the nonce. An unavailable store counts as absent. */
function takeState(): string | null {
  const storage = stateStorage();
  if (storage === null) return null;
  try {
    const stored = storage.getItem(GOOGLE_STATE_STORAGE_KEY);
    storage.removeItem(GOOGLE_STATE_STORAGE_KEY);
    return stored === null || stored === "" ? null : stored;
  } catch {
    return null;
  }
}

/** 32 random bytes as base64url, or null when the platform has no CSPRNG. */
function randomState(): string | null {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") return null;

  const bytes = new Uint8Array(32);
  cryptoApi.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The URL the auth service sends the browser back to: this origin, this path,
 * the query the page already had, and the nonce. The hash is dropped because
 * nothing in M1 routes on one.
 */
function returnUrl(state: string, referralCode?: string): string | null {
  if (typeof window === "undefined") return null;
  const href = window.location?.href;
  if (typeof href !== "string" || href === "") return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  // A `tauri://` origin cannot present the same-origin cookie either, so it is
  // refused here as well as hidden in the gate.
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  url.searchParams.delete(OAUTH_RETURN_PARAM);
  url.searchParams.delete(OAUTH_ERROR_PARAM);
  url.searchParams.delete(REFERRAL_PARAM);
  const code = parseReferralCode(referralCode);
  if (code !== null) url.searchParams.set(REFERRAL_PARAM, code);
  url.searchParams.set(OAUTH_RETURN_PARAM, state);
  url.hash = "";
  return url.toString();
}

/** Removes the return leg from the address bar without adding a history entry. */
function stripReturn(url: URL): void {
  try {
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`
    );
  } catch {
    // A sandboxed frame can refuse the rewrite; the caller still has the answer.
  }
}

/**
 * Reads and clears the Google return leg on the current URL. The read is not
 * memoised: taking the nonce and the query parameter makes every later read
 * report nothing, so a caller that must ask twice holds the first answer.
 */
export function readGoogleReturn(): GoogleReturn {
  if (typeof window === "undefined") return { kind: "none" };
  const href = window.location?.href;
  if (typeof href !== "string" || href === "") return { kind: "none" };

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { kind: "none" };
  }

  const returned = url.searchParams.get(OAUTH_RETURN_PARAM);
  if (returned === null) return { kind: "none" };
  const error = url.searchParams.get(OAUTH_ERROR_PARAM);

  // The leg is single-use: the authorization code and the service's own state
  // cookie are both spent by the time this page loads, so a reload cannot retry
  // it. Taking it out of the address bar here also keeps a refused return from
  // being replayed by a refresh.
  url.searchParams.delete(OAUTH_RETURN_PARAM);
  url.searchParams.delete(OAUTH_ERROR_PARAM);
  stripReturn(url);

  const expected = takeState();
  if (expected === null || returned === "" || returned !== expected) {
    return { kind: "rejected" };
  }
  if (error === null || error === "") return { kind: "completed" };
  return error.trim().toLowerCase() === ACCESS_DENIED ? { kind: "cancelled" } : { kind: "failed" };
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

function postInit(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}

/**
 * Creates the client. The base URL is resolved once and restricted to the page
 * origin, so a misconfigured environment cannot send this call elsewhere.
 */
export function createGoogleSignInClient(
  options: GoogleSignInClientOptions = {}
): GoogleSignInPort {
  const baseUrl = configuredAuthBaseUrl(options.baseUrl);
  const fetchImpl: AuthFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return {
    async begin(options: GoogleSignInBeginOptions = {}): Promise<void> {
      const state = randomState();
      if (state === null || !writeState(state)) throw new SocialSignInFailure();

      const callbackURL = returnUrl(state, options.referralCode);
      if (callbackURL === null) {
        clearState();
        throw new SocialSignInFailure();
      }

      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/sign-in/social`, {
          ...postInit({
            provider: GOOGLE_PROVIDER,
            // The error leg carries the same nonce, so a cancel and a refusal
            // are told apart by the same check as a success.
            callbackURL,
            errorCallbackURL: callbackURL
          }),
          credentials: "include",
          cache: "no-store",
          mode: "same-origin",
          redirect: "error",
          referrerPolicy: "no-referrer"
        });
      } catch {
        clearState();
        throw new SocialSignInFailure();
      }

      if (!response.ok) {
        clearState();
        // A 404 from this path is better-auth's PROVIDER_NOT_FOUND: the service
        // has no Google client, so every retry would fail the same way.
        const unavailable = response.status === 404;
        await discard(response);
        throw unavailable ? new SocialUnavailableFailure() : new SocialSignInFailure();
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        clearState();
        throw new SocialSignInFailure();
      }

      const url =
        body !== null && typeof body === "object"
          ? (body as { readonly url?: unknown }).url
          : undefined;
      if (typeof url !== "string" || !isNavigableUrl(url)) {
        clearState();
        throw new SocialSignInFailure();
      }

      // The value comes from the auth service, so it is checked against the
      // schemes a browser can navigate to before it becomes a navigation sink.
      window.location.assign(url);
    }
  };
}

function pageProtocol(): string | null {
  if (typeof window === "undefined") return null;
  const href = window.location?.href;
  if (typeof href !== "string" || href === "") return null;
  try {
    return new URL(href).protocol;
  } catch {
    return null;
  }
}

/**
 * `https:` anywhere, and `http:` only from an `http:` page. An `https:` page
 * must never be handed to a plaintext authorization endpoint, because the code
 * that comes back would travel without transport security.
 */
function isNavigableUrl(value: string): boolean {
  let protocol: string;
  try {
    ({ protocol } = new URL(value));
  } catch {
    return false;
  }
  if (protocol === "https:") return true;
  return protocol === "http:" && pageProtocol() === "http:";
}

/** The app's shared client. It targets the same auth base as sign-in. */
export const googleSignInClient: GoogleSignInPort = createGoogleSignInClient();
