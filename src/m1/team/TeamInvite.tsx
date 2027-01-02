import { useEffect, useRef, useState } from "react";
import type { AuthPort } from "@/ports/auth";
import type {
  BillingTeamInvitePreview,
  BillingTeamInviteRole,
  BillingTeamPort
} from "@/ports/billing";
import type { NativeDeviceSignIn } from "@/adapters/native/m1DeviceSignIn";
import type { NativePasswordSignIn } from "@/adapters/native/m1PasswordSignIn";
import type { NativeOAuthSignIn } from "@/adapters/native/m1OAuthSignIn";
import { AuthPageLayout } from "@/components/AuthPageLayout";
import { betterAuthClient } from "@/adapters/better-auth/http";
import { PLAN_PATH } from "@/m1/planRoute";
import { M1AuthGate } from "@/m1/M1AuthGate";
import { useM1Auth } from "@/m1/useM1Auth";
import { M1Button } from "@/m1/ui/M1Button";
import { formatBillingDate } from "@/m1/plan/billingFormat";
import { INVITE_ROLE_LABELS, teamSwitchErrorMessage } from "./teamFormat";
import { TeamNotice, TEAM_PANEL_CLASS } from "./TeamUi";
import { readTeamInviteTokenFromHash, stripTeamInviteFragment } from "./teamInviteEntry";

export interface TeamInviteProps {
  auth?: AuthPort;
  team?: BillingTeamPort | null;
  /** Story/test seam; production reads the fragment once in the browser. */
  initialToken?: string | null;
  /** Story/test seam; production opens `/plan` in the same origin. */
  navigate?: (path: string) => void;
  nativeSignIn?: NativeDeviceSignIn;
  nativePassword?: NativePasswordSignIn;
  nativeOAuth?: NativeOAuthSignIn;
}

type TokenState = { readonly valid: true; readonly token: string } | { readonly valid: false };

type PreviewState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly preview: BillingTeamInvitePreview }
  | { readonly status: "error"; readonly kind: string };

function resolveTokenState(initialToken: string | null | undefined): TokenState {
  if (initialToken !== undefined) {
    if (initialToken === null) return { valid: false };
    const token = readTeamInviteTokenFromHash(`#token=${initialToken}`);
    return token === null ? { valid: false } : { valid: true, token };
  }
  if (typeof window === "undefined") return { valid: false };
  let hash: string;
  try {
    hash = window.location.hash ?? "";
  } catch {
    return { valid: false };
  }
  const token = readTeamInviteTokenFromHash(hash);
  return token === null ? { valid: false } : { valid: true, token };
}

function defaultNavigate(path: string): void {
  if (typeof window === "undefined" || window.location === undefined) return;
  try {
    window.location.assign(path);
  } catch {
    // A sandboxed renderer may not implement navigation; the invite is accepted.
  }
}

function InvalidInvitePage() {
  return (
    <AuthPageLayout
      testId="team-invite-invalid"
      width="recovery"
      title="This invite link isn't valid"
      description="Ask the team owner for a new invitation."
    />
  );
}

/**
 * `/team-invite#token=...` pre-router entry.
 *
 * The token is captured once from the fragment, the fragment is stripped, and
 * the token is only ever held in component state and passed to the team port.
 * It never reaches the DOM, storage, console output, or a query string.
 */
export function TeamInvite(props: TeamInviteProps) {
  const { initialToken } = props;
  const [tokenState] = useState<TokenState>(() => resolveTokenState(initialToken));

  useEffect(() => {
    if (initialToken !== undefined) return;
    if (typeof window === "undefined" || window.history === undefined) return;
    stripTeamInviteFragment(window.location, window.history);
  }, [initialToken]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const previous = document.title;
    document.title = "Teams invite · Cottage";
    return () => {
      document.title = previous;
    };
  }, []);

  if (!tokenState.valid) return <InvalidInvitePage />;
  return <TeamInviteFlow token={tokenState.token} {...props} />;
}

interface TeamInviteFlowProps extends TeamInviteProps {
  readonly token: string;
}

function TeamInviteFlow({
  token,
  auth: authPort,
  team = null,
  navigate,
  nativeSignIn,
  nativePassword,
  nativeOAuth
}: TeamInviteFlowProps) {
  const auth = useM1Auth(authPort, {
    sessionOnly: true,
    nativeSignIn,
    nativePassword,
    nativeOAuth
  });
  const signedIn = auth.status === "signed-in" || auth.status === "unentitled";
  const [previewState, setPreviewState] = useState<PreviewState>({ status: "loading" });
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState("");
  const [accepted, setAccepted] = useState<{
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly role: BillingTeamInviteRole;
  } | null>(null);
  const [switchState, setSwitchState] = useState<"idle" | "switching" | "switched" | "error">(
    "idle"
  );
  const [switchError, setSwitchError] = useState("");
  const [resending, setResending] = useState(false);
  const [verificationNotice, setVerificationNotice] = useState("");
  const [verificationError, setVerificationError] = useState("");
  const mountedRef = useRef(true);
  const invalidateRef = useRef(auth.invalidateSession);

  useEffect(() => {
    invalidateRef.current = auth.invalidateSession;
  }, [auth.invalidateSession]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    setPreviewState({ status: "loading" });
    setAcceptError("");

    if (team === null) {
      setPreviewState({ status: "error", kind: "unavailable" });
      return;
    }

    void (async () => {
      let result;
      try {
        result = await team.previewInvite(token);
      } catch {
        result = { kind: "unknown" } as const;
      }
      if (cancelled) return;
      if (result.kind === "ok") {
        setPreviewState({ status: "ready", preview: result.invite });
        return;
      }
      if (result.kind === "unauthenticated") {
        invalidateRef.current("Your session expired. Sign in again.");
        return;
      }
      setPreviewState({ status: "error", kind: result.kind });
    })();

    return () => {
      cancelled = true;
    };
  }, [signedIn, team, token, previewAttempt]);

  async function doSwitchWorkspace(workspaceId: string): Promise<void> {
    if (team === null) {
      setSwitchState("error");
      setSwitchError("Couldn't switch workspaces. Open Plan and choose the team there.");
      return;
    }
    setSwitchState("switching");
    setSwitchError("");
    let result;
    try {
      result = await team.switchWorkspace(workspaceId);
    } catch {
      if (!mountedRef.current) return;
      setSwitchState("error");
      setSwitchError(teamSwitchErrorMessage("unknown"));
      return;
    }
    if (!mountedRef.current) return;
    if (result.kind === "ok") {
      setSwitchState("switched");
      setSwitchError("");
    } else {
      setSwitchState("error");
      setSwitchError(teamSwitchErrorMessage(result.kind));
    }
  }

  async function handleAccept(): Promise<void> {
    if (accepting || team === null || previewState.status !== "ready") return;
    setAccepting(true);
    setAcceptError("");
    let result;
    try {
      result = await team.acceptInvite(token);
    } catch {
      result = { kind: "unknown" } as const;
    }
    if (!mountedRef.current) return;
    setAccepting(false);

    if (result.kind === "ok") {
      const workspaceName = previewState.preview.workspaceName;
      setAccepted({ workspaceId: result.workspaceId, workspaceName, role: result.role });
      void doSwitchWorkspace(result.workspaceId);
      return;
    }
    if (result.kind === "unauthenticated") {
      invalidateRef.current("Your session expired. Sign in again.");
      return;
    }
    switch (result.kind) {
      case "invalid":
        setAcceptError("This invite link isn't valid. Ask the team owner for a new invitation.");
        break;
      case "forbidden":
        setAcceptError(
          "This invite was sent to a different email address. Sign in with the invited address and try again."
        );
        break;
      case "not-found":
        setAcceptError(
          "This invite is no longer available. It may have been accepted, revoked, or replaced."
        );
        break;
      case "expired":
        setAcceptError("This invite has expired. Ask the team owner to send a new invitation.");
        break;
      case "conflict":
        setAcceptError(
          "Couldn't accept this invite. The team may be full, inactive, or you may already be a member. Ask the team owner for help."
        );
        break;
      case "unavailable":
        setAcceptError("Teams invitations aren't available right now. Try again later.");
        break;
      case "email-unverified":
        setAcceptError(
          "Verify your email address before accepting this invite. Check your inbox for the verification link."
        );
        break;
      case "network":
        setAcceptError("Couldn't reach the server. Check your connection and try again.");
        break;
      default:
        setAcceptError("Couldn't accept this invite. Try again.");
        break;
    }
  }

  async function handleResend(): Promise<void> {
    if (resending) return;
    setResending(true);
    setVerificationNotice("");
    setVerificationError("");
    try {
      if (auth.pendingEmail !== null) {
        await auth.resendVerification();
      } else if (auth.email !== null) {
        // The signed-in session knows the current address even when it was not
        // created through the pending-verification gate. The cookie remains
        // authoritative; this only asks the server to mail the link again.
        await (authPort ?? betterAuthClient).sendVerificationEmail({ email: auth.email });
      } else {
        throw new Error("missing email");
      }
      if (mountedRef.current) setVerificationNotice("Verification email sent.");
    } catch {
      if (mountedRef.current) {
        setVerificationError("Couldn't send the verification email. Try again.");
      }
    } finally {
      if (mountedRef.current) setResending(false);
    }
  }

  function handleOpenPlan(): void {
    try {
      (navigate ?? defaultNavigate)(PLAN_PATH);
    } catch {
      // Navigation is best-effort; the accepted team is already active.
    }
  }

  function retryPreview(): void {
    setPreviewAttempt((value) => value + 1);
  }

  function signOut(): void {
    void Promise.resolve(auth.signOut()).catch(() => {});
  }

  if (!signedIn) {
    return (
      <M1AuthGate
        status={auth.status}
        message={auth.message}
        pendingEmail={auth.pendingEmail}
        verifyEmailDescription="We sent you an email. Open the link to verify your account, then reopen your invitation link to join the team."
        onSignIn={auth.signIn}
        onSignUp={auth.signUp}
        onResend={auth.resendVerification}
        onSignOut={signOut}
        onRetry={auth.retry}
        nativeSignIn={
          auth.authMode === "native"
            ? {
                state: auth.nativeState,
                userCode: auth.nativeUserCode,
                verificationUri: auth.nativeVerificationUri,
                onBegin: auth.beginNativeSignIn,
                onCancel: auth.cancelNativeSignIn,
                onSignInWithPassword: auth.signInWithPassword,
                onSignUpWithPassword: auth.signUpWithPassword,
                onSignInWithGoogle: auth.signInWithGoogle,
                onCancelGoogle: auth.cancelGoogleSignIn,
                onRequestPasswordReset: auth.requestPasswordReset
              }
            : undefined
        }
      />
    );
  }

  if (accepted !== null) {
    const roleLabel = INVITE_ROLE_LABELS[accepted.role];
    return (
      <AuthPageLayout
        testId="team-invite-accepted"
        width="recovery"
        title={`You joined ${accepted.workspaceName}`}
        description={`You're now a ${roleLabel} of ${accepted.workspaceName}.`}
      >
        <div className="flex flex-col gap-4">
          <div className={TEAM_PANEL_CLASS}>
            <p className="text-m1-sm leading-5 text-m1-ink-2">
              {accepted.workspaceName} · {roleLabel}
            </p>
          </div>

          {switchState === "switching" ? (
            <p role="status" aria-live="polite" className="text-m1-sm text-m1-ink-2">
              Switching to {accepted.workspaceName}…
            </p>
          ) : null}
          {switchState === "switched" ? (
            <p
              role="status"
              aria-live="polite"
              data-testid="team-invite-switch-status"
              className="text-m1-sm text-m1-signal-text"
            >
              You&apos;re now using {accepted.workspaceName}.
            </p>
          ) : null}
          <TeamNotice tone="error" testId="team-invite-switch-error">
            {switchError}
          </TeamNotice>

          <M1Button
            variant="primary"
            size="lg"
            className="w-full"
            data-testid="team-invite-open-plan"
            onClick={handleOpenPlan}
          >
            Open Plan
          </M1Button>

          {switchState === "error" ? (
            <M1Button
              variant="secondary"
              size="lg"
              className="w-full"
              data-testid="team-invite-switch"
              onClick={() => void doSwitchWorkspace(accepted.workspaceId)}
            >
              Switch to {accepted.workspaceName}
            </M1Button>
          ) : null}

          <p className="text-m1-xs leading-5 text-m1-ink-3">
            Open Plan to see your team workspace and manage members, invitations, seats, and
            billing.
          </p>
        </div>
      </AuthPageLayout>
    );
  }

  if (previewState.status === "loading") {
    return (
      <AuthPageLayout
        testId="team-invite-loading"
        width="recovery"
        title="Checking your invitation"
        description="One moment while we confirm this invitation."
      >
        <p role="status" aria-live="polite" className="text-m1-sm text-m1-ink-2">
          Checking your invitation…
        </p>
      </AuthPageLayout>
    );
  }

  if (previewState.status === "error") {
    const kind = previewState.kind;
    if (kind === "invalid") return <InvalidInvitePage />;

    if (kind === "unauthenticated") {
      return (
        <AuthPageLayout
          testId="team-invite-session-expired"
          width="recovery"
          title="Your session expired"
          description="Sign in again to continue with this invitation."
        />
      );
    }

    if (kind === "email-unverified") {
      return (
        <AuthPageLayout
          testId="team-invite-unverified"
          width="recovery"
          title="Verify your email to accept"
          description="Verify your email address before accepting this invite. Check your inbox for the verification link, then reopen this invitation."
        >
          <div className="flex flex-col gap-3">
            <TeamNotice tone="error" testId="team-invite-verify-error">
              {verificationError}
            </TeamNotice>
            <TeamNotice tone="success" testId="team-invite-verify-status">
              {verificationNotice}
            </TeamNotice>
            <M1Button
              variant="primary"
              size="lg"
              className="w-full"
              data-testid="team-invite-verified"
              onClick={retryPreview}
            >
              I&apos;ve verified my email
            </M1Button>
            <M1Button
              variant="secondary"
              size="lg"
              className="w-full"
              data-testid="team-invite-resend"
              disabled={resending}
              onClick={() => void handleResend()}
            >
              {resending ? "Sending…" : "Resend verification email"}
            </M1Button>
          </div>
        </AuthPageLayout>
      );
    }

    if (kind === "forbidden") {
      return (
        <AuthPageLayout
          testId="team-invite-error"
          width="recovery"
          title="This invite is for a different email"
          description="This invite was sent to a different email address. Sign in with the invited address and try again."
        >
          <div className="flex flex-col gap-3">
            <M1Button
              variant="primary"
              size="lg"
              className="w-full"
              data-testid="team-invite-sign-out"
              onClick={signOut}
            >
              Sign out
            </M1Button>
            <M1Button variant="secondary" size="lg" className="w-full" onClick={retryPreview}>
              Retry
            </M1Button>
          </div>
        </AuthPageLayout>
      );
    }

    let title = "Couldn't check this invite";
    let description = "Try again in a moment.";
    let showRetry = true;
    if (kind === "not-found") {
      title = "This invite is no longer available";
      description =
        "It may have been accepted, revoked, or replaced. Ask the team owner for a new invitation.";
      showRetry = false;
    } else if (kind === "expired") {
      title = "This invite has expired";
      description = "Ask the team owner to send a new invitation.";
      showRetry = false;
    } else if (kind === "unavailable") {
      title = "Invitations aren't available right now";
      description = "Try again later, or ask the team owner to resend the invite.";
    } else if (kind === "network") {
      description = "Check your connection and try again.";
    }

    return (
      <AuthPageLayout
        testId="team-invite-error"
        width="recovery"
        title={title}
        description={description}
      >
        <div className="flex flex-col gap-3">
          {showRetry ? (
            <M1Button
              variant="primary"
              size="lg"
              className="w-full"
              data-testid="team-invite-retry"
              onClick={retryPreview}
            >
              Retry
            </M1Button>
          ) : null}
          <M1Button variant="secondary" size="lg" className="w-full" onClick={signOut}>
            Sign out
          </M1Button>
        </div>
      </AuthPageLayout>
    );
  }

  const preview = previewState.preview;
  const roleLabel = INVITE_ROLE_LABELS[preview.role];

  return (
    <AuthPageLayout
      testId="team-invite-card"
      width="recovery"
      title={`You're invited to ${preview.workspaceName}`}
      description={`Join ${preview.workspaceName} as ${roleLabel}.`}
    >
      <div className="flex flex-col gap-4">
        <div className={TEAM_PANEL_CLASS}>
          <dl className="flex flex-col gap-2.5">
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-m1-sm text-m1-ink-2">Workspace</dt>
              <dd className="text-m1-sm font-semibold text-m1-ink">{preview.workspaceName}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-m1-sm text-m1-ink-2">Role</dt>
              <dd className="text-m1-sm font-semibold text-m1-ink">{roleLabel}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-m1-sm text-m1-ink-2">Invitation expires</dt>
              <dd className="text-m1-sm font-semibold text-m1-ink">
                {formatBillingDate(preview.expiresAt)}
              </dd>
            </div>
          </dl>
        </div>

        <p className="text-m1-sm leading-5 text-m1-ink-2">
          Team members share one Teams plan and its seats. Your chats and memory stay private to
          you.
        </p>

        <TeamNotice tone="error" testId="team-invite-accept-error">
          {acceptError}
        </TeamNotice>

        <M1Button
          variant="primary"
          size="lg"
          className="w-full"
          data-testid="team-invite-accept"
          disabled={accepting}
          onClick={() => void handleAccept()}
        >
          {accepting ? "Joining team…" : "Accept invite"}
        </M1Button>
        <p className="text-m1-xs leading-5 text-m1-ink-3">
          Nothing changes until you choose Accept invite.
        </p>
      </div>
    </AuthPageLayout>
  );
}
