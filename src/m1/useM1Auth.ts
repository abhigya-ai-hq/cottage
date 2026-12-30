import { useCallback, useEffect, useRef, useState } from "react";
import { betterAuthClient, PasswordResetFailure } from "@/adapters/better-auth/http";
import {
  readGoogleReturn,
  SOCIAL_CANCELLED_MESSAGE,
  SOCIAL_FAILED_MESSAGE,
  type GoogleReturn
} from "@/adapters/better-auth/social";
import { NativeDeviceFailure, type NativeDeviceSignIn } from "@/adapters/native/m1DeviceSignIn";
import {
  NativePasswordFailure,
  type NativePasswordSignIn
} from "@/adapters/native/m1PasswordSignIn";
import {
  isOAuthCallbackUrl,
  NativeOAuthCallbackCancelled,
  tauriOAuthCallbackSource,
  watchOAuthCallback,
  type NativeOAuthCallback,
  type NativeOAuthCallbackSource
} from "@/adapters/native/m1OAuthCallback";
import { NativeOAuthFailure, type NativeOAuthSignIn } from "@/adapters/native/m1OAuthSignIn";
import { tauriAppFocusSource, type AppFocusSource } from "@/adapters/native/m1AppFocus";
import {
  AuthFailure,
  safeAuthMessage,
  type AuthPort,
  type AuthSession,
  type SignInInput,
  type SignUpInput,
  type SignUpResult,
  type TokenProvider
} from "@/ports/auth";
import { takeResetToken } from "./passwordReset";
import { cachedEntitled, cachedSubject, clearToken, getToken } from "./token";
import { clearInstructions } from "./instructions";
import { defaultOfflineSessionStore, type OfflineSessionStore } from "./offlineSession";
import { openExternalUrl } from "@/utils/openUrl";

export type M1AuthStatus =
  | "loading"
  | "signed-out"
  | "verify-email"
  | "signed-in"
  | "unentitled"
  | "unavailable";

export type M1AuthState = Readonly<{
  status: M1AuthStatus;
  /** The authenticated account's entitlement-token subject when known; null otherwise. */
  userId: string | null;
  /** Fixed, safe copy; never backend text. */
  message: string | null;
  /**
   * False only when the identity came from the local cache because the auth
   * service could not be reached. Reads work; sending needs a live session.
   * Absent means live.
   */
  liveSession?: boolean;
}>;

/**
 * Web sign-in uses the same-origin cookie; native uses email and password,
 * with the device grant as the fallback.
 */
export type M1AuthMode = "web" | "native";

export type M1NativeSignInState = "idle" | "beginning" | "waiting" | "error";

export type M1Auth = M1AuthState & {
  /**
   * Display-only signed-in address. It is never used for authorization or
   * persistence; the session cookie and entitlement-token claims remain authoritative.
   */
  email: string | null;
  /** Display-only provider avatar URL; the monogram stands in when absent. */
  image: string | null;
  signIn(input: SignInInput): Promise<void>;
  signUp(input: SignUpInput): Promise<void>;
  signOut(): Promise<void>;
  retry(): void;
  /** The address awaiting verification when status is "verify-email". */
  pendingEmail: string | null;
  /** Re-sends the verification link for pendingEmail. */
  resendVerification(): Promise<void>;
  tokenProvider: TokenProvider;
  /** A proxy 401 means the cookie session is gone. */
  invalidateSession(message?: string): void;
  /** A proxy 402 means the current account cannot run inference. */
  requireEntitlement(message?: string): void;
  authMode: M1AuthMode;
  nativeState: M1NativeSignInState;
  nativeUserCode: string | null;
  nativeVerificationUri: string | null;
  beginNativeSignIn(): Promise<void>;
  cancelNativeSignIn(): Promise<void>;
  /** Native email and password, handled by the shell without a browser. */
  signInWithPassword(email: string, password: string): Promise<void>;
  signUpWithPassword(email: string, password: string, name: string): Promise<void>;
  /** Native Google: browser handoff, then the shell claims the grant. */
  signInWithGoogle(): Promise<void>;
  /** Stops a Google handoff that is waiting for its callback. */
  cancelGoogleSignIn(): Promise<void>;
  /** Native password reset mail; the link opens in a browser. */
  requestPasswordReset(email: string): Promise<void>;
};

const SIGNED_OUT = { status: "signed-out", userId: null, message: null } as const;

/**
 * One stateless deep-link source for the shell. Built once so the restore
 * effect's dependencies stay stable; the Tauri modules load on first use.
 */
const DEFAULT_OAUTH_CALLBACK_SOURCE = tauriOAuthCallbackSource();

/** Foreground return for the browser leg; built once for a stable default. */
const DEFAULT_APP_FOCUS_SOURCE = tauriAppFocusSource();

/**
 * The browser leg's ceiling. The shell keeps the verifier for five minutes,
 * but the gate stops early: two minutes is long enough for a real round trip
 * and short enough that a closed browser tab does not strand the button.
 */
export const OAUTH_WAIT_TIMEOUT_MS = 120 * 1000;

/**
 * How long to give a deep link after the app comes back to the foreground.
 * A callback delivered during this window wins; anything later is abandoned.
 */
const OAUTH_ABANDON_GRACE_MS = 1200;

const NATIVE_IDLE: Readonly<{
  state: M1NativeSignInState;
  userCode: string | null;
  verificationUri: string | null;
}> = { state: "idle", userCode: null, verificationUri: null };

function errorStatus(error: unknown): number | undefined {
  if (error !== null && typeof error === "object" && "status" in error) {
    const status = (error as { readonly status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

function failureMessage(error: unknown): string {
  return error instanceof AuthFailure ? safeAuthMessage(error.code) : safeAuthMessage("unknown");
}

const EMAIL_VERIFIED_PARAM = "email-verified";

/**
 * The line the signed-out gate shows after a load that carried an outcome.
 * A round trip that reported success but restored no session is a failure, not
 * a sign-in.
 */
function signedOutMessage(emailVerified: boolean, google: GoogleReturn): string | null {
  if (google.kind === "cancelled") return SOCIAL_CANCELLED_MESSAGE;
  if (google.kind === "completed" || google.kind === "failed") return SOCIAL_FAILED_MESSAGE;
  return emailVerified ? "Email verified. Sign in." : null;
}

/**
 * Removes `?email-verified=1` from the address bar and reports whether it was
 * present. The verification link redirects here; consuming it keeps a refresh
 * from showing the success copy again.
 */
function consumeEmailVerifiedParam(): boolean {
  if (typeof window === "undefined") return false;
  const url = new URL(window.location.href);
  if (url.searchParams.get(EMAIL_VERIFIED_PARAM) !== "1") return false;
  url.searchParams.delete(EMAIL_VERIFIED_PARAM);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return true;
}

/**
 * Owns the M1 auth gate's state. Web sign-in uses the HttpOnly cookie and keeps
 * only the in-memory entitlement token. Native sign-in uses email and password,
 * with the Rust device grant as the fallback; the long-lived session token
 * stays in the OS keychain and the only credential this hook holds is still the
 * short-lived entitlement token behind `tokenProvider`.
 *
 * Restoring a session mints once so the entitlement and user id used by the UI
 * come from the same claims the proxy verifies, not from a possibly stale
 * session body.
 */
export function useM1Auth(
  authPort: AuthPort = betterAuthClient,
  options: {
    readonly nativeSignIn?: NativeDeviceSignIn;
    /** Native email and password; combined with `nativeSignIn` in the shell. */
    readonly nativePassword?: NativePasswordSignIn;
    /** Native Google handoff; the shell keeps the PKCE verifier. */
    readonly nativeOAuth?: NativeOAuthSignIn;
    /** Test seam for deep-link delivery; defaults to the Tauri shell. */
    readonly oauthCallbackSource?: NativeOAuthCallbackSource;
    /** Test seam for the app's foreground signals; defaults to the Tauri shell. */
    readonly appFocus?: AppFocusSource;
    /** Test seam for opening the start URL; defaults to the shared opener. */
    readonly openExternal?: (url: string) => Promise<boolean>;
    /**
     * How long to wait for the deep link. Defaults to the shell's two-minute
     * wait; tests shorten it.
     */
    readonly oauthWaitMs?: number;
    /** Test seam for the foreground grace window. Defaults to 1200 ms. */
    readonly oauthAbandonGraceMs?: number;
    /**
     * Session-only screens (the device approval page) need the cookie session
     * and entitlement, not an entitlement token. Minting there would make
     * approval depend on `/api/auth/entitlement-token` being healthy.
     */
    readonly sessionOnly?: boolean;
    /** Test seam for the last-verified identity cache. */
    readonly offlineSession?: OfflineSessionStore;
  } = {}
): M1Auth {
  const nativeSignIn = options.nativeSignIn;
  const nativePassword = options.nativePassword;
  const nativeOAuth = options.nativeOAuth;
  const oauthCallbackSource = options.oauthCallbackSource ?? DEFAULT_OAUTH_CALLBACK_SOURCE;
  const appFocus = options.appFocus ?? DEFAULT_APP_FOCUS_SOURCE;
  const openExternal = options.openExternal ?? openExternalUrl;
  const oauthWaitMs = options.oauthWaitMs ?? OAUTH_WAIT_TIMEOUT_MS;
  const oauthAbandonGraceMs = options.oauthAbandonGraceMs ?? OAUTH_ABANDON_GRACE_MS;
  const sessionOnly = options.sessionOnly === true;
  const offlineSession = options.offlineSession ?? defaultOfflineSessionStore();
  const authRef = useRef(authPort);
  const [state, setState] = useState<M1AuthState>({
    status: "loading",
    userId: null,
    message: null
  });
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [image, setImage] = useState<string | null>(null);
  /**
   * The display identity for a session a native flow just established. The
   * claim and device replies carry no address or avatar, so the session record
   * is the only source. A failed read is not a sign-in failure: the account is
   * signed in, and the footer falls back to "Signed in" and the monogram.
   */
  const readIdentity = useCallback(async (): Promise<{
    email: string | null;
    image: string | null;
  }> => {
    try {
      const session = await authRef.current.getSession();
      return { email: session?.email ?? null, image: session?.image ?? null };
    } catch {
      return { email: null, image: null };
    }
  }, []);
  const [native, setNative] = useState(NATIVE_IDLE);
  const runRef = useRef(0);
  const mountedRef = useRef(true);
  // The Google return leg is read once per mounted hook. Reading it takes the
  // nonce out of storage and the query out of the address bar, so every later
  // read reports nothing — and StrictMode runs the restore effect twice.
  // `restore` replaces the value with `none` once it has applied it, so a
  // later `retry()` does not replay the outcome.
  const googleReturnRef = useRef<GoogleReturn | null>(null);
  // The live Google wait, if one is running. Unmount, sign-out, and any other
  // sign-in mechanism stop it so a late callback cannot commit.
  const oauthWaitRef = useRef<NativeOAuthCallback | null>(null);
  // The active password attempt, if one is running. Calling the shell's begin
  // command while idle would discard the stored session, so only an actual
  // in-flight attempt may be abandoned.
  const passwordAttemptRef = useRef<symbol | null>(null);

  useEffect(() => {
    authRef.current = authPort;
  }, [authPort]);

  // Read through a ref: a call site that builds the port per render must not
  // re-run the unmount cleanup, which would abandon an in-flight sign-in.
  const nativePasswordRef = useRef(nativePassword);
  useEffect(() => {
    nativePasswordRef.current = nativePassword;
  }, [nativePassword]);

  const nativeOAuthRef = useRef(nativeOAuth);
  useEffect(() => {
    nativeOAuthRef.current = nativeOAuth;
  }, [nativeOAuth]);

  /**
   * Starts a new Rust attempt epoch without using the result when a password
   * run is actually in flight. The command also discards the stored session, so
   * an abandoned run cannot leave a live token for the next launch. An idle
   * abandon (startup, remount, retry) must not touch the stored session.
   */
  const abandonPasswordAttempt = useCallback(() => {
    if (passwordAttemptRef.current === null) return;
    passwordAttemptRef.current = null;
    void nativePasswordRef.current?.beginAttempt().catch(() => {});
  }, []);

  /**
   * Stops a Google wait and drops the shell's in-flight attempt, so a callback
   * that arrives after the UI moved on has no verifier to claim with. The
   * cancel command discards the stored session, so only an active wait may
   * trigger it.
   */
  const abandonOAuthAttempt = useCallback(() => {
    if (oauthWaitRef.current === null) return;
    oauthWaitRef.current.stop();
    oauthWaitRef.current = null;
    void nativeOAuthRef.current?.cancel().catch(() => {});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runRef.current += 1;
      abandonPasswordAttempt();
      abandonOAuthAttempt();
    };
  }, [abandonOAuthAttempt, abandonPasswordAttempt]);

  useEffect(() => {
    if (!nativeSignIn) return;
    return () => {
      void nativeSignIn.cancel().catch(() => {});
    };
  }, [nativeSignIn]);

  const commit = useCallback((runId: number, next: M1AuthState) => {
    if (runId === runRef.current && mountedRef.current) setState(next);
  }, []);

  const tokenProvider = useCallback<TokenProvider>(
    (force = false) => getToken(() => authRef.current.mintToken(), force),
    []
  );

  /**
   * The one case a cached identity may stand in for a live session: the auth
   * service could not be reached at all. Only a transport failure carries the
   * `network` code; a 401, a 5xx, or an unreadable response never gets here, so
   * a revoked or invalid session can never be presented as "offline".
   */
  const enterCachedSession = useCallback(
    async (runId: number, cause: unknown, expectedUserId?: string): Promise<boolean> => {
      if (!(cause instanceof AuthFailure) || cause.code !== "network") return false;
      const cached = await offlineSession.read();
      if (cached === null || runId !== runRef.current) return false;
      // A live lookup that named another account must never be paired with a
      // cached identity for a different one.
      if (expectedUserId !== undefined && cached.userId !== expectedUserId) return false;
      clearToken();
      setPendingEmail(null);
      setEmail(null);
      setImage(null);
      commit(runId, {
        status: "signed-in",
        userId: cached.userId,
        message: null,
        liveSession: false
      });
      return true;
    },
    [commit, offlineSession]
  );

  const enterSession = useCallback(
    async (
      runId: number,
      force: boolean,
      sessionUserId?: string,
      sessionEntitled?: boolean
    ): Promise<void> => {
      if (sessionOnly) {
        if (sessionUserId === undefined) {
          commit(runId, {
            status: "unavailable",
            userId: null,
            message: safeAuthMessage("unknown")
          });
          return;
        }
        setPendingEmail(null);
        commit(
          runId,
          sessionEntitled === true
            ? { status: "signed-in", userId: sessionUserId, message: null }
            : {
                status: "unentitled",
                userId: sessionUserId,
                message: "This account is not entitled to run inference yet."
              }
        );
        return;
      }

      try {
        await tokenProvider(force);
      } catch (error) {
        if (runId !== runRef.current) return;
        clearToken();
        if (errorStatus(error) === 401) {
          // A revoked session is not an offline identity.
          void offlineSession.clear();
          commit(runId, {
            status: "signed-out",
            userId: null,
            message: "Your session expired. Sign in again."
          });
          return;
        }
        if (errorStatus(error) === 402) {
          commit(runId, {
            status: "unentitled",
            userId: sessionUserId ?? cachedSubject(),
            message: "This account is not entitled to run inference yet."
          });
          return;
        }
        if (await enterCachedSession(runId, error, sessionUserId)) return;
        commit(runId, {
          status: "unavailable",
          userId: sessionUserId ?? null,
          message: failureMessage(error)
        });
        return;
      }

      if (runId !== runRef.current) return;

      const userId = cachedSubject();
      if (userId === null || (sessionUserId !== undefined && sessionUserId !== userId)) {
        clearToken();
        commit(runId, {
          status: "unavailable",
          userId: null,
          message: safeAuthMessage("unknown")
        });
        return;
      }

      setPendingEmail(null);
      commit(
        runId,
        cachedEntitled() === true
          ? { status: "signed-in", userId, message: null }
          : {
              status: "unentitled",
              userId,
              message: "This account is not entitled to run inference yet."
            }
      );
    },
    [commit, enterCachedSession, offlineSession, sessionOnly, tokenProvider]
  );

  const restore = useCallback(() => {
    const runId = runRef.current + 1;
    runRef.current = runId;
    setState({ status: "loading", userId: null, message: null });
    setNative(NATIVE_IDLE);
    setEmail(null);
    setImage(null);
    // Read the port through its ref, not the prop: a caller that rebuilds it
    // per render must not change this callback's identity and re-run the mount
    // effect, which would bump the run and drop an in-flight sign-in.
    const oauth = nativeOAuthRef.current;

    void (async () => {
      // A callback that arrived while no gate was listening — a webview reload
      // in the middle of the browser leg — is claimed against the attempt the
      // shell still holds. The shell only hands it over while that attempt is
      // live, so a stale deep link cannot sign anyone out. A failed claim falls
      // through to the ordinary restore.
      if (oauth) {
        const launched = await oauthCallbackSource.launchCallback().catch(() => null);
        if (runId !== runRef.current) return;
        if (launched !== null && isOAuthCallbackUrl(launched)) {
          try {
            const earlier = await oauth.claim(launched);
            if (runId !== runRef.current) return;
            const identity = await readIdentity();
            if (runId !== runRef.current) return;
            setEmail(identity.email);
            setImage(identity.image);
            await enterSession(runId, true, earlier.userId);
            return;
          } catch {
            if (runId !== runRef.current) return;
          }
        }
      }

      const emailVerified = consumeEmailVerifiedParam();
      // Read the return leg once per page load. The ref exists for StrictMode,
      // which runs this effect twice in the same turn; the `finally` below stops
      // a later restore — `retry()` is this same function — from replaying it.
      if (googleReturnRef.current === null) googleReturnRef.current = readGoogleReturn();
      const google = googleReturnRef.current;

      try {
        // A return leg this tab cannot account for is refused. The callback sets
        // its cookie before this page loads, so refusing means dropping that
        // session instead of presenting it as a completed Google sign-in.
        if (google.kind === "rejected") {
          clearToken();
          try {
            await authRef.current.signOut();
          } catch {
            // A failed sign-out leaves the callback's cookie live, so the
            // session is re-read below rather than assumed gone.
          }
          if (runId !== runRef.current) return;

          let survivor: boolean;
          try {
            survivor = (await authRef.current.getSession()) !== null;
          } catch {
            // An unreadable session is not evidence that it was dropped.
            survivor = true;
          }
          if (runId !== runRef.current) return;

          setPendingEmail(null);
          setEmail(null);
          setImage(null);
          // A rejected return leg is a sign-out; the cached identity must not
          // outlive it.
          void offlineSession.clear();
          // A session that outlived the sign-out is the login-CSRF outcome the
          // nonce exists to stop. Claiming it is gone would be worse than saying
          // the gate cannot reach a safe state, so a survivor is not dismissed.
          commit(
            runId,
            survivor
              ? { status: "unavailable", userId: null, message: SOCIAL_FAILED_MESSAGE }
              : { ...SIGNED_OUT, message: SOCIAL_FAILED_MESSAGE }
          );
          return;
        }

        try {
          const session = await authRef.current.getSession();
          if (runId !== runRef.current) return;

          if (session === null) {
            clearToken();
            void offlineSession.clear();
            setPendingEmail(null);
            setEmail(null);
            setImage(null);
            commit(runId, { ...SIGNED_OUT, message: signedOutMessage(emailVerified, google) });
            return;
          }

          // A reset link opened from an active session is not actionable: the
          // gate never mounts while signed in, so nothing else would take the
          // token out of the address bar. A signed-out page keeps it for the
          // gate, which needs it to survive a reload.
          takeResetToken();

          setEmail(session.email ?? null);
          setImage(session.image ?? null);
          await enterSession(runId, false, session.userId, session.entitled);
        } catch (error) {
          if (runId !== runRef.current) return;
          if (errorStatus(error) === 401) {
            clearToken();
            void offlineSession.clear();
            setEmail(null);
            setImage(null);
            commit(runId, SIGNED_OUT);
            return;
          }
          if (await enterCachedSession(runId, error)) return;
          commit(runId, { status: "unavailable", userId: null, message: failureMessage(error) });
        }
      } finally {
        // Only the run that owns the state consumes the outcome. A superseded
        // StrictMode run leaves it for its successor, and a restore after that
        // one starts from `none`.
        if (runId === runRef.current) googleReturnRef.current = { kind: "none" };
      }
    })();
  }, [commit, enterCachedSession, enterSession, oauthCallbackSource, offlineSession, readIdentity]);

  useEffect(() => {
    restore();
    return () => {
      runRef.current += 1;
    };
  }, [restore]);

  const signIn = useCallback(
    async (input: SignInInput): Promise<void> => {
      const runId = runRef.current + 1;
      runRef.current = runId;
      clearToken();

      try {
        await authRef.current.signIn(input);
      } catch (error) {
        if (
          runId === runRef.current &&
          error instanceof AuthFailure &&
          error.code === "EMAIL_NOT_VERIFIED"
        ) {
          setPendingEmail(input.email);
          setEmail(null);
          setImage(null);
          commit(runId, {
            status: "verify-email",
            userId: null,
            message: "Verify your email address before signing in."
          });
          return;
        }
        setPendingEmail(null);
        commit(runId, SIGNED_OUT);
        throw error;
      }

      if (runId !== runRef.current) return;
      setPendingEmail(null);
      setEmail(input.email);
      setImage(null);
      const session = sessionOnly ? await authRef.current.getSession() : null;
      if (runId !== runRef.current) return;
      if (sessionOnly && session === null) {
        commit(runId, SIGNED_OUT);
        return;
      }
      await enterSession(runId, true, session?.userId, session?.entitled);
    },
    [commit, enterSession, sessionOnly]
  );

  const signUp = useCallback(
    async (input: SignUpInput): Promise<void> => {
      const runId = runRef.current + 1;
      runRef.current = runId;
      clearToken();

      let result: SignUpResult;
      try {
        result = await authRef.current.signUp(input);
      } catch (error) {
        setPendingEmail(null);
        commit(runId, SIGNED_OUT);
        throw error;
      }

      if (runId !== runRef.current) return;
      if (!result.sessionCreated) {
        setPendingEmail(input.email);
        setEmail(null);
        setImage(null);
        commit(runId, {
          status: "verify-email",
          userId: null,
          message: "Check your email to verify your account, then sign in."
        });
        return;
      }

      setPendingEmail(null);
      setEmail(input.email);
      setImage(null);
      const session = sessionOnly ? await authRef.current.getSession() : null;
      if (runId !== runRef.current) return;
      if (sessionOnly && session === null) {
        commit(runId, SIGNED_OUT);
        return;
      }
      await enterSession(runId, true, session?.userId, session?.entitled);
    },
    [commit, enterSession, sessionOnly]
  );

  const signOut = useCallback(async (): Promise<void> => {
    runRef.current += 1;
    abandonPasswordAttempt();
    abandonOAuthAttempt();
    clearToken();
    // The instruction belongs to the browser profile, not the account, so it
    // must not survive on a shared profile and reach whoever signs in next.
    clearInstructions();
    void offlineSession.clear();
    setPendingEmail(null);
    setEmail(null);
    setImage(null);
    setNative(NATIVE_IDLE);
    if (mountedRef.current) setState(SIGNED_OUT);

    try {
      await authRef.current.signOut();
    } catch {
      // The local sign-out already dropped the token and the UI state.
    }
  }, [abandonOAuthAttempt, abandonPasswordAttempt, offlineSession]);

  const beginNativeSignIn = useCallback(async (): Promise<void> => {
    if (!nativeSignIn) return;
    abandonPasswordAttempt();
    abandonOAuthAttempt();
    const runId = runRef.current + 1;
    runRef.current = runId;
    clearToken();
    setPendingEmail(null);
    setEmail(null);
    setImage(null);
    setNative({ state: "beginning", userCode: null, verificationUri: null });
    commit(runId, SIGNED_OUT);

    try {
      const begin = await nativeSignIn.begin();
      if (runId !== runRef.current || !mountedRef.current) {
        void nativeSignIn.cancel().catch(() => {});
        return;
      }
      setNative({
        state: "waiting",
        userCode: begin.userCode,
        verificationUri: begin.verificationUri
      });

      // Let the waiting card paint before the OS leaves the app, then hand off.
      // The poll starts regardless, and a failed opener leaves the code usable.
      let openPending = true;
      const openTimer = setTimeout(() => {
        if (openPending && runId === runRef.current && mountedRef.current) {
          void nativeSignIn.open(begin).catch(() => {});
        }
      }, 0);

      const session = await nativeSignIn.wait().finally(() => {
        // Approval can beat the timer; never open a browser after the flow ends.
        openPending = false;
        clearTimeout(openTimer);
      });
      if (runId !== runRef.current || !mountedRef.current) return;
      setNative(NATIVE_IDLE);
      const identity = await readIdentity();
      if (runId !== runRef.current || !mountedRef.current) return;
      setEmail(identity.email);
      setImage(identity.image);
      // Minting once validates that the entitlement-token subject matches the
      // session the device flow produced; entitlement comes from the token.
      await enterSession(runId, true, session.userId);
    } catch (error) {
      if (runId !== runRef.current || !mountedRef.current) return;
      if (error instanceof NativeDeviceFailure && error.code === "cancelled") {
        setNative(NATIVE_IDLE);
        commit(runId, SIGNED_OUT);
        return;
      }
      const message =
        error instanceof NativeDeviceFailure ? error.message : safeAuthMessage("unknown");
      setNative({ state: "error", userCode: null, verificationUri: null });
      commit(runId, { status: "signed-out", userId: null, message });
    }
  }, [
    abandonOAuthAttempt,
    abandonPasswordAttempt,
    commit,
    enterSession,
    nativeSignIn,
    readIdentity
  ]);

  const cancelNativeSignIn = useCallback(async (): Promise<void> => {
    if (!nativeSignIn) return;
    abandonPasswordAttempt();
    abandonOAuthAttempt();
    runRef.current += 1;
    setPendingEmail(null);
    setNative(NATIVE_IDLE);
    try {
      await nativeSignIn.cancel();
    } catch {
      // The local view is already cancelled; the Rust flag is best effort.
    }
  }, [abandonOAuthAttempt, abandonPasswordAttempt, nativeSignIn]);

  /**
   * Email and password, handled entirely by the shell: the long-lived session
   * token goes to the OS store in Rust, and only the account id comes back.
   * Entering the session is the same call the device grant makes, so the
   * entitlement-token mint and the entitlement check keep one implementation.
   *
   * Each attempt takes a Rust epoch first. The hook abandons that epoch on
   * unmount, retry, sign-out, invalidation, or another sign-in mechanism, so a
   * result that arrives after the UI moved on cannot save a session.
   */
  const signInWithPassword = useCallback(
    async (email: string, password: string): Promise<void> => {
      if (!nativePassword) throw new NativePasswordFailure("unknown");
      abandonOAuthAttempt();
      const runId = runRef.current + 1;
      runRef.current = runId;
      clearToken();
      setPendingEmail(null);
      setEmail(null);
      setImage(null);
      setNative(NATIVE_IDLE);
      commit(runId, SIGNED_OUT);

      const attemptMarker = Symbol("password-attempt");
      passwordAttemptRef.current = attemptMarker;
      let session: AuthSession;
      try {
        const attempt = await nativePassword.beginAttempt();
        if (runId !== runRef.current || !mountedRef.current) return;
        session = await nativePassword.signIn(email, password, attempt);
      } catch (error) {
        if (error instanceof NativePasswordFailure && error.code === "cancelled") return;
        if (runId !== runRef.current || !mountedRef.current) return;
        // An unverified address is not a failed credential. Keep the address
        // and offer the resend instead of a dead-end error on the form.
        if (error instanceof NativePasswordFailure && error.code === "email-unverified") {
          setPendingEmail(email);
          setEmail(null);
          setImage(null);
          commit(runId, {
            status: "verify-email",
            userId: null,
            message: "Verify your email address before signing in."
          });
          return;
        }
        // The gate renders the failure's fixed copy; the auth state stays
        // signed out so the form remains mounted.
        commit(runId, SIGNED_OUT);
        throw error;
      } finally {
        if (passwordAttemptRef.current === attemptMarker) passwordAttemptRef.current = null;
      }

      if (runId !== runRef.current || !mountedRef.current) return;
      setPendingEmail(null);
      setEmail(email);
      setImage(null);
      await enterSession(runId, true, session.userId);
    },
    [abandonOAuthAttempt, commit, enterSession, nativePassword]
  );

  const signUpWithPassword = useCallback(
    async (email: string, password: string, name: string): Promise<void> => {
      if (!nativePassword) throw new NativePasswordFailure("unknown");
      abandonOAuthAttempt();
      const runId = runRef.current + 1;
      runRef.current = runId;
      clearToken();
      setPendingEmail(null);
      setEmail(null);
      setImage(null);
      setNative(NATIVE_IDLE);
      commit(runId, SIGNED_OUT);

      const attemptMarker = Symbol("password-attempt");
      passwordAttemptRef.current = attemptMarker;
      let result: Awaited<ReturnType<NativePasswordSignIn["signUp"]>>;
      try {
        const attempt = await nativePassword.beginAttempt();
        if (runId !== runRef.current || !mountedRef.current) return;
        result = await nativePassword.signUp(email, password, name, attempt);
      } catch (error) {
        if (error instanceof NativePasswordFailure && error.code === "cancelled") return;
        if (runId !== runRef.current || !mountedRef.current) return;
        commit(runId, SIGNED_OUT);
        throw error;
      } finally {
        if (passwordAttemptRef.current === attemptMarker) passwordAttemptRef.current = null;
      }

      if (runId !== runRef.current || !mountedRef.current) return;
      if (result.kind === "verification-required") {
        // The service answered success without a token. Nothing was stored, so
        // this is the verify-email state, not a signed-in one.
        setPendingEmail(email);
        setEmail(null);
        setImage(null);
        commit(runId, {
          status: "verify-email",
          userId: null,
          message: "Check your email to verify your account, then sign in."
        });
        return;
      }

      setPendingEmail(null);
      setEmail(email);
      setImage(null);
      await enterSession(runId, true, result.session.userId);
    },
    [abandonOAuthAttempt, commit, enterSession, nativePassword]
  );

  /**
   * Google, handed off to the browser. Rust generated the PKCE verifier and
   * kept it; this only opens the URL, waits for the callback the shell forwards,
   * and asks Rust to claim it. Entering the session is the same call the
   * password path makes, with the same run/epoch guards: a cancelled wait or an
   * unmounted gate cannot commit the session a late callback carries.
   */
  const signInWithGoogle = useCallback(async (): Promise<void> => {
    if (!nativeOAuth) throw new NativeOAuthFailure("unknown");
    // Stop a local wait only. `begin` replaces the shell attempt, so no verifier
    // can outlive this run; an explicit cancel here could race that begin.
    oauthWaitRef.current?.stop();
    oauthWaitRef.current = null;
    const runId = runRef.current + 1;
    runRef.current = runId;
    clearToken();
    setPendingEmail(null);
    setEmail(null);
    setImage(null);
    setNative(NATIVE_IDLE);
    commit(runId, SIGNED_OUT);

    const watcher = watchOAuthCallback(oauthCallbackSource);
    oauthWaitRef.current = watcher;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let focusFinished = false;
    // A holder, not a plain `let`: the listener is assigned from a promise
    // callback, so control-flow narrowing would not see it in `finally`.
    const focusBridge: { stop: (() => void) | null } = { stop: null };
    let leftForeground = false;
    // A deep link that already arrived wins over any later focus return, and a
    // claim that already ran owns whatever token it saved. Both checks are
    // load-bearing: `cancel_oauth_flow` deletes a stored token unconditionally.
    let delivered = false;
    let claimed = false;
    // One live return at a time: focus and visibility can report the same
    // return twice, and a second grace timer would cancel twice. A departure
    // inside the grace window clears it again.
    let returned = false;
    let abandon: (error: unknown) => void = () => {};
    const abandoned = new Promise<never>((_, reject) => {
      abandon = reject;
    });
    // A cancelled flow may replace this promise before it is awaited.
    abandoned.catch(() => {});

    /**
     * A foreground gain alone is not proof of a round trip: permission dialogs
     * and activity churn can focus the window while the browser is still up.
     * Only a gain after an observed background edge counts as a return. The
     * bridge reports both window focus and document visibility, so on Android
     * the WebView's `hidden` → `visible` carries the return when the window
     * focus event never arrives. Give the deep link a short grace window, then
     * drop the shell attempt exactly like Cancel does. The claim never ran, so
     * there is no saved token to delete.
     */
    const onForegroundChanged = (focused: boolean): void => {
      if (!focused) {
        leftForeground = true;
        return;
      }
      if (!leftForeground) return;
      leftForeground = false;
      if (delivered || claimed || returned) return;
      if (runId !== runRef.current || !mountedRef.current) return;
      returned = true;
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        // Left again inside the grace: not a final return, so the next one
        // must still be able to cancel.
        if (leftForeground) {
          returned = false;
          return;
        }
        if (delivered || claimed) return;
        if (runId !== runRef.current || !mountedRef.current) return;
        abandon(new NativeOAuthFailure("abandoned"));
        watcher.stop();
        void nativeOAuth.cancel().catch(() => {});
      }, oauthAbandonGraceMs);
    };

    try {
      await watcher.start();
      if (runId !== runRef.current || !mountedRef.current) return;
      const url = await nativeOAuth.begin();
      if (runId !== runRef.current || !mountedRef.current) return;

      // An OS-owned auth tab keeps the flow inside the app. It opens the URL
      // Rust generated; platforms without one report `unsupported`, and the
      // system browser stays the fallback.
      let opened = await nativeOAuth.open();
      if (!opened) {
        try {
          opened = await openExternal(url);
        } catch {
          opened = false;
        }
      }
      if (!opened) throw new NativeOAuthFailure("unavailable");

      // The shell's verifier expires on the same clock. A user who closes the
      // browser tab without approving must not be left on "Opening Google…".
      // Created before the focus bridge is armed: a hung `watch` must not
      // remove the ceiling.
      const expiry = new Promise<never>((_, reject) => {
        expiryTimer = setTimeout(() => reject(new NativeOAuthFailure("expired")), oauthWaitMs);
      });

      // Armed after the browser opens, and not awaited: the wait below races
      // the timeout regardless. A listener that arrives after the flow ended is
      // stopped immediately.
      void appFocus
        .watch(onForegroundChanged)
        .then((stop) => {
          if (focusFinished) {
            stop();
            return;
          }
          focusBridge.stop = stop;
        })
        .catch(() => {});
      if (runId !== runRef.current || !mountedRef.current) return;
      const callback = watcher.wait().then((callbackUrl) => {
        delivered = true;
        return callbackUrl;
      });

      const callbackUrl = await Promise.race([callback, expiry, abandoned]);
      if (runId !== runRef.current || !mountedRef.current) return;
      const session = await nativeOAuth.claim(callbackUrl);
      claimed = true;
      if (runId !== runRef.current || !mountedRef.current) return;
      const identity = await readIdentity();
      if (runId !== runRef.current || !mountedRef.current) return;
      setPendingEmail(null);
      setEmail(identity.email);
      setImage(identity.image);
      await enterSession(runId, true, session.userId);
    } catch (error) {
      // A wait stopped by unmount, sign-out, or another mechanism is silent.
      if (error instanceof NativeOAuthCallbackCancelled) return;
      if (runId !== runRef.current || !mountedRef.current) return;
      commit(runId, SIGNED_OUT);
      throw error instanceof NativeOAuthFailure ? error : new NativeOAuthFailure("unknown");
    } finally {
      if (expiryTimer !== undefined) clearTimeout(expiryTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      focusFinished = true;
      focusBridge.stop?.();
      if (oauthWaitRef.current === watcher) oauthWaitRef.current = null;
      watcher.stop();
    }
  }, [
    appFocus,
    commit,
    enterSession,
    nativeOAuth,
    oauthAbandonGraceMs,
    oauthCallbackSource,
    oauthWaitMs,
    openExternal,
    readIdentity
  ]);

  /**
   * Ends a waiting Google handoff. The shell attempt is dropped and its epoch
   * moves on, so a callback that still arrives cannot be claimed.
   */
  const cancelGoogleSignIn = useCallback(async (): Promise<void> => {
    if (!nativeOAuth) return;
    abandonOAuthAttempt();
    runRef.current += 1;
    setPendingEmail(null);
    setEmail(null);
    setImage(null);
    commit(runRef.current, SIGNED_OUT);
  }, [abandonOAuthAttempt, commit, nativeOAuth]);

  const requestPasswordReset = useCallback(
    async (email: string): Promise<void> => {
      if (!nativePassword) throw new PasswordResetFailure("unknown");
      try {
        await nativePassword.requestPasswordReset(email);
      } catch (error) {
        const code = error instanceof NativePasswordFailure ? error.code : "unknown";
        if (code === "rate-limited") throw new PasswordResetFailure("RATE_LIMITED");
        if (code === "unavailable") throw new PasswordResetFailure("network");
        throw new PasswordResetFailure("unknown");
      }
    },
    [nativePassword]
  );

  const retry = useCallback(() => {
    abandonPasswordAttempt();
    abandonOAuthAttempt();
    restore();
  }, [abandonOAuthAttempt, abandonPasswordAttempt, restore]);

  const invalidateSession = useCallback(
    (message: string = "Your session expired. Sign in again."): void => {
      runRef.current += 1;
      abandonPasswordAttempt();
      abandonOAuthAttempt();
      clearToken();
      // A revoked session must not survive as an offline identity.
      void offlineSession.clear();
      setPendingEmail(null);
      setEmail(null);
      setImage(null);
      setNative(NATIVE_IDLE);
      if (mountedRef.current) setState({ status: "signed-out", userId: null, message });
    },
    [abandonOAuthAttempt, abandonPasswordAttempt, offlineSession]
  );

  const requireEntitlement = useCallback(
    (message: string = "This account is not entitled to run inference yet."): void => {
      runRef.current += 1;
      abandonPasswordAttempt();
      abandonOAuthAttempt();
      clearToken();
      setPendingEmail(null);
      setNative(NATIVE_IDLE);
      if (mountedRef.current) {
        // Keep the known user id so an explicit sign-out from the unentitled
        // gate can still remove that account's local transcript.
        setState((current) => ({ status: "unentitled", userId: current.userId, message }));
      }
    },
    [abandonOAuthAttempt, abandonPasswordAttempt]
  );

  const resendVerification = useCallback(async (): Promise<void> => {
    if (pendingEmail === null) throw new AuthFailure("unknown");
    await authRef.current.sendVerificationEmail({ email: pendingEmail });
  }, [pendingEmail]);

  return {
    ...state,
    email,
    image,
    signIn,
    signUp,
    signOut,
    retry,
    pendingEmail,
    resendVerification,
    tokenProvider,
    invalidateSession,
    requireEntitlement,
    authMode: nativeSignIn ? "native" : "web",
    nativeState: native.state,
    nativeUserCode: native.userCode,
    nativeVerificationUri: native.verificationUri,
    beginNativeSignIn,
    cancelNativeSignIn,
    signInWithPassword,
    signUpWithPassword,
    signInWithGoogle,
    cancelGoogleSignIn,
    requestPasswordReset
  };
}
