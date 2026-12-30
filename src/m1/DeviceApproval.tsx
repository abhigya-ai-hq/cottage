import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import { AuthPageLayout } from "@/components/AuthPageLayout";
import { betterAuthClient } from "@/adapters/better-auth/http";
import {
  deviceApprovalClient,
  type DeviceApprovalErrorKind,
  type DeviceApprovalPort
} from "@/adapters/better-auth/deviceApproval";
import type { AuthPort } from "@/ports/auth";
import { M1AuthGate } from "./M1AuthGate";
import { M1Button } from "./ui/M1Button";
import { M1Seal } from "./ui/M1Seal";
import { useM1Auth } from "./useM1Auth";
import {
  DEVICE_CODE_LENGTH,
  normalizeDeviceCode,
  stripDeviceApprovalQuery
} from "./deviceApprovalEntry";

export type DeviceApprovalProps = {
  /** Injection point for tests; defaults to the app's same-origin client. */
  auth?: AuthPort;
  /** Injection point for tests; defaults to the same-origin device client. */
  device?: DeviceApprovalPort;
  /** Test seam; production waits `SLOW_LOAD_MS` before admitting a stall. */
  slowLoadMs?: number;
};

type Decision = "approve" | "deny";
type SignedInStatus = "signed-in" | "unentitled";

/**
 * Requests on this page either answer or hang. Past this, the page stops
 * implying progress and says so. The owner gate (`GATE_SLOW_MS` in `M1App`)
 * uses the same threshold.
 */
const SLOW_LOAD_MS = 10_000;

const ERROR_COPY: Record<DeviceApprovalErrorKind, string> = {
  invalid: "That code isn't valid. Check the code in Cottage and try again.",
  expired: "That code expired. Start a new sign-in from Cottage.",
  decided: "That code was already approved or denied. Start a new sign-in from Cottage.",
  unauthenticated: "Your session expired. Sign in again.",
  "rate-limited": "Too many attempts. Wait a moment and try again.",
  network: "Could not reach the sign-in service. Check your connection and try again.",
  unknown: "Could not complete that request. Try again."
};

const INCOMPLETE_CODE_COPY = "Enter the code shown in Cottage.";
const ERROR_ID = "device-approval-error";

function isSignedIn(status: string): status is SignedInStatus {
  return status === "signed-in" || status === "unentitled";
}

/** `ABCDEFGH` reads as `ABCD-EFGH`, the form the user typed. */
function formatDeviceCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/**
 * `ABCDEFGH` announced one character at a time.
 *
 * Read as a word the code collides with ordinary English, and read at speed it
 * becomes two four-letter chunks. The visible form is hidden from assistive
 * technology and this is read instead, the same rule the link screen uses for
 * its one-time code.
 */
function spokenDeviceCode(code: string): string {
  return `Sign-in code: ${code.split("").join(", ")}.`;
}

function focusIfPossible(node: HTMLElement | null): void {
  if (node && typeof node.focus === "function") node.focus();
}

function reloadPage(): void {
  if (typeof window === "undefined") return;
  try {
    window.location.reload();
  } catch {
    // A sandboxed renderer may not implement navigation. The page is still
    // usable; the stall notice is the only thing that needed the way out.
  }
}

/**
 * True once `active` has been true for longer than `delayMs`. `resetKey`
 * restarts the clock, so a second attempt never inherits the first one's
 * stall. The owner gate uses the same shape in `M1App`.
 */
function useStalledLoad(active: boolean, resetKey: string, delayMs: number): boolean {
  const [stalled, setStalled] = useState(false);

  useEffect(() => {
    if (!active) {
      setStalled(false);
      return;
    }
    setStalled(false);
    const timer = setTimeout(() => setStalled(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs, resetKey]);

  return stalled;
}

/**
 * The way out of a request that has stopped making progress. A `status`
 * region, so the admission is announced rather than silently appearing.
 */
function SlowLoadNotice({
  children,
  actionLabel,
  onAction,
  testId
}: {
  children: ReactNode;
  actionLabel: string;
  onAction: () => void;
  testId: string;
}) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface p-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="flex items-start gap-2 text-m1-sm leading-5 text-m1-ink">
        <span className="flex h-5 shrink-0 items-center" aria-hidden="true">
          <span className="h-1.5 w-1.5 rounded-full bg-m1-warning" />
        </span>
        <span>{children}</span>
      </p>
      <M1Button
        type="button"
        variant="secondary"
        size="sm"
        className="shrink-0 self-start px-3 !text-m1-xs sm:self-auto"
        onClick={onAction}
      >
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        {actionLabel}
      </M1Button>
    </div>
  );
}

/**
 * Web approval for a native device sign-in (RFC 8628-style user code).
 *
 * Security posture: the user must type the code shown by the native app. The
 * page never reads a code from the URL and strips any query string from the
 * address bar, so a crafted link cannot prefill or approve a device. Responses
 * are reduced to fixed copy, so backend error text never reaches the DOM. The
 * page authenticates with the normal same-origin cookie and is usable by an
 * account that cannot run inference.
 */
export function DeviceApproval({
  auth: authPort = betterAuthClient,
  device = deviceApprovalClient,
  slowLoadMs = SLOW_LOAD_MS
}: DeviceApprovalProps = {}) {
  // Approval needs only the cookie session and entitlement. It must not depend
  // on minting an entitlement token: `/api/auth/entitlement-token` being down
  // would otherwise block a valid user from approving a device.
  const auth = useM1Auth(authPort, { sessionOnly: true });
  const [code, setCode] = useState("");
  const [email, setEmail] = useState<string | null>(null);
  const [accountRead, setAccountRead] = useState<"loading" | "ready" | "unavailable">("loading");
  const [notice, setNotice] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState<Decision | null>(null);
  const [verified, setVerified] = useState<{ readonly code: string } | null>(null);
  const [done, setDone] = useState<"approved" | "denied" | null>(null);
  const pageRef = useRef<HTMLElement | null>(null);
  const codeRef = useRef<HTMLInputElement | null>(null);
  const errorRef = useRef<HTMLParagraphElement | null>(null);

  const signedIn = isSignedIn(auth.status);
  const invalidateSession = auth.invalidateSession;
  const busy = checking || submitting !== null;
  const stalled = useStalledLoad(busy, checking ? "check" : (submitting ?? "idle"), slowLoadMs);

  useEffect(() => {
    if (notice === null) return;
    // The code form keeps focus in its input: the alert is announced on its
    // own, and the correction happens where the user already is. The decision
    // step has no input, so the error itself takes focus.
    if (verified === null) {
      focusIfPossible(codeRef.current);
      return;
    }
    focusIfPossible(errorRef.current);
  }, [notice, verified]);

  // The code is never taken from the URL, and no query string is kept around.
  useEffect(() => {
    if (typeof window === "undefined" || !window.location || !window.history) return;
    stripDeviceApprovalQuery(window.location, window.history);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const previous = document.title;
    document.title = "Approve sign-in · Cottage";
    return () => {
      document.title = previous;
    };
  }, []);

  // A full-page screen otherwise starts with focus on the document, so a
  // screen reader begins at the top with no page name. Place focus on the page
  // region when it mounts (after the auth gate resolves), and again when the
  // document comes back from the back/forward cache. A control the user is
  // already on is never pulled away.
  const placePageFocus = useCallback((): void => {
    const page = pageRef.current;
    if (page === null) return;
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (active !== null && active !== document.body) return;
    page.focus({ preventScroll: true });
  }, []);

  const attachPage = useCallback(
    (node: HTMLElement | null): void => {
      pageRef.current = node;
      if (node === null) return;
      placePageFocus();
    },
    [placePageFocus]
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    window.addEventListener("pageshow", placePageFocus);
    return () => window.removeEventListener("pageshow", placePageFocus);
  }, [placePageFocus]);

  // The auth hook exposes the opaque user id, not the address. Fetch the
  // session once more so the user can confirm which account is being used.
  // A stalled or failed read says so instead of showing a bare fallback.
  useEffect(() => {
    if (!signedIn) {
      setEmail(null);
      setAccountRead("loading");
      return;
    }

    let active = true;
    setAccountRead("loading");
    void authPort
      .getSession()
      .then((session) => {
        if (!active) return;
        if (session === null) {
          invalidateSession("Your session expired. Sign in again.");
          return;
        }
        setEmail(session.email ?? null);
        setAccountRead("ready");
      })
      .catch(() => {
        if (!active) return;
        setEmail(null);
        setAccountRead("unavailable");
      });

    return () => {
      active = false;
    };
  }, [authPort, auth.userId, invalidateSession, signedIn]);

  function handleFailure(kind: DeviceApprovalErrorKind): void {
    if (kind === "unauthenticated") {
      invalidateSession("Your session expired. Sign in again.");
      return;
    }
    setNotice(ERROR_COPY[kind]);
  }

  async function checkCode(): Promise<void> {
    if (checking || submitting !== null) return;

    const candidate = normalizeDeviceCode(code);
    setNotice(null);
    if (candidate.length !== DEVICE_CODE_LENGTH) {
      setVerified(null);
      setNotice(INCOMPLETE_CODE_COPY);
      return;
    }

    setChecking(true);
    setVerified(null);
    try {
      const result = await device.check(candidate);
      if (result.kind === "pending") {
        setVerified({ code: candidate });
        return;
      }
      if (result.kind === "approved" || result.kind === "denied") {
        setNotice(ERROR_COPY.decided);
        return;
      }
      handleFailure(result.kind);
    } catch {
      setNotice(ERROR_COPY.unknown);
    } finally {
      setChecking(false);
    }
  }

  async function decide(decision: Decision): Promise<void> {
    if (verified === null || submitting !== null) return;

    const userCode = verified.code;
    setNotice(null);
    setSubmitting(decision);
    try {
      const result =
        decision === "approve" ? await device.approve(userCode) : await device.deny(userCode);

      if (decision === "approve" && result.kind === "approved") {
        setDone("approved");
        return;
      }
      if (decision === "deny" && result.kind === "denied") {
        setDone("denied");
        return;
      }
      if (result.kind === "approved" || result.kind === "denied") {
        setVerified(null);
        setNotice(ERROR_COPY.decided);
        return;
      }
      if (result.kind === "pending") {
        setNotice(ERROR_COPY.unknown);
        return;
      }
      if (
        result.kind === "invalid" ||
        result.kind === "expired" ||
        result.kind === "decided" ||
        result.kind === "unauthenticated"
      ) {
        setVerified(null);
      }
      handleFailure(result.kind);
    } catch {
      setNotice(ERROR_COPY.unknown);
    } finally {
      setSubmitting(null);
    }
  }

  function submitCode(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void checkCode();
  }

  if (!signedIn) {
    return (
      <M1AuthGate
        status={auth.status}
        message={auth.message}
        pendingEmail={auth.pendingEmail}
        onSignIn={auth.signIn}
        onSignUp={auth.signUp}
        onResend={auth.resendVerification}
        onSignOut={() => void auth.signOut()}
        onRetry={auth.retry}
      />
    );
  }

  if (done !== null) {
    return <ResultPage decision={done} />;
  }

  const confirming = verified !== null;
  const complete = normalizeDeviceCode(code).length === DEVICE_CODE_LENGTH;
  const accountLabel =
    email ?? (accountRead === "loading" ? "Checking the signed-in account…" : "your account");
  const slowCopy =
    submitting !== null
      ? "This is taking longer than usual. The sign-in service has not answered yet."
      : "This is taking longer than usual. The code has not been checked yet.";

  return (
    <AuthPageLayout
      testId="device-approval-card"
      width="recovery"
      title={confirming ? "Approve this sign-in?" : "Approve sign-in"}
      description={confirming ? undefined : "Enter the code shown in Cottage."}
    >
      <section
        ref={attachPage}
        tabIndex={-1}
        aria-label="Device sign-in approval"
        data-testid="device-approval-page"
        className="grid gap-4 focus:!outline-none"
      >
        {confirming ? (
          <div data-testid="device-approval-request" className="grid gap-4">
            <div className="rounded-m1-md bg-m1-surface-2 p-4">
              <code
                aria-hidden="true"
                className="m1-mono m1-tabular block text-m1-heading font-semibold leading-7 tracking-[0.18em] text-m1-ink"
              >
                {formatDeviceCode(verified.code)}
              </code>
              <p className="m1-sr-only">{spokenDeviceCode(verified.code)}</p>
              <p
                data-testid="device-approval-email"
                aria-live="polite"
                className="mt-1 truncate text-m1-xs text-m1-ink-3"
                title={email ?? undefined}
              >
                {accountLabel}
              </p>
            </div>

            <p className="text-m1-sm leading-5 text-m1-ink-2">
              Only approve if you started this sign-in on that device. Approving signs the device in
              to this account; denying keeps it signed out.
            </p>

            {notice !== null && (
              <p
                id={ERROR_ID}
                ref={errorRef}
                tabIndex={-1}
                role="alert"
                data-testid="device-approval-error"
                className="flex items-start gap-2 text-m1-sm text-m1-danger"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{notice}</span>
              </p>
            )}

            {stalled ? (
              <SlowLoadNotice
                testId="device-approval-slow"
                actionLabel="Reload"
                onAction={reloadPage}
              >
                {slowCopy}
              </SlowLoadNotice>
            ) : null}

            <div className="grid grid-cols-2 gap-4">
              <M1Button
                type="button"
                size="lg"
                onClick={() => void decide("approve")}
                disabled={submitting !== null}
                aria-label="Approve device sign-in"
              >
                {submitting === "approve" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : null}
                Approve
              </M1Button>
              <M1Button
                type="button"
                size="lg"
                variant="secondary"
                autoFocus
                onClick={() => void decide("deny")}
                disabled={submitting !== null}
                aria-label="Deny device sign-in"
              >
                {submitting === "deny" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : null}
                Deny
              </M1Button>
            </div>
          </div>
        ) : (
          <form onSubmit={submitCode} noValidate className="grid gap-4">
            <input
              id="device-approval-code"
              data-testid="device-approval-code"
              ref={codeRef}
              name="device-code"
              value={code}
              onChange={(event) => {
                setCode(normalizeDeviceCode(event.target.value));
                setNotice(null);
              }}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              inputMode="text"
              maxLength={12}
              placeholder="ABCD-EFGH"
              aria-label="Sign-in code"
              aria-invalid={notice !== null}
              aria-describedby={notice !== null ? ERROR_ID : undefined}
              disabled={checking}
              className="m1-field-input m1-mono h-14 !text-m1-heading font-semibold uppercase tracking-[0.18em] text-center"
            />

            <p
              data-testid="device-approval-email"
              aria-live="polite"
              className="truncate text-center text-m1-xs text-m1-ink-3"
              title={email ?? undefined}
            >
              {accountLabel}
            </p>

            {notice !== null && (
              <p
                id={ERROR_ID}
                ref={errorRef}
                tabIndex={-1}
                role="alert"
                data-testid="device-approval-error"
                className="flex items-start gap-2 text-m1-sm text-m1-danger"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{notice}</span>
              </p>
            )}

            {stalled ? (
              <SlowLoadNotice
                testId="device-approval-slow"
                actionLabel="Reload"
                onAction={reloadPage}
              >
                {slowCopy}
              </SlowLoadNotice>
            ) : null}

            <M1Button
              type="button"
              size="lg"
              className="w-full"
              onClick={() => void checkCode()}
              disabled={busy || !complete}
              aria-label="Continue"
            >
              {checking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : null}
              {checking ? "Checking…" : "Continue"}
            </M1Button>
          </form>
        )}
      </section>
    </AuthPageLayout>
  );
}

function ResultPage({ decision }: { decision: "approved" | "denied" }) {
  const approved = decision === "approved";
  const outcomeRef = useRef<HTMLDivElement | null>(null);

  // Approving or denying replaces the step that owned focus. Put it on the
  // outcome instead of letting it fall to the document, so the result is
  // announced rather than only drawn. The result page carries no control that
  // can already hold focus, so this always takes it.
  const attachOutcome = useCallback((node: HTMLDivElement | null): void => {
    outcomeRef.current = node;
    if (node === null) return;
    node.focus({ preventScroll: true });
  }, []);

  return (
    <AuthPageLayout
      testId="device-approval-result"
      title={approved ? "Approved" : "Denied"}
      align="center"
      footer={false}
      media={
        <div className="flex justify-center">
          <M1Seal state={approved ? "verified" : "neutral"} size={40} />
        </div>
      }
    >
      <div
        ref={attachOutcome}
        tabIndex={-1}
        aria-label={approved ? "Sign-in approved" : "Sign-in denied"}
        data-testid="device-approval-outcome"
        className="flex flex-col gap-1 focus:!outline-none"
      >
        <p className="text-center text-m1-sm text-m1-ink-2">
          {approved ? "This device can now open Cottage." : "This device stays signed out."}
        </p>
        <p className="text-center text-m1-sm text-m1-ink-2">You can close this window.</p>
      </div>
    </AuthPageLayout>
  );
}
