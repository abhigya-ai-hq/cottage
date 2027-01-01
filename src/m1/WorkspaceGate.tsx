/**
 * Workspace gate card: the quiet pre-onboarding surface that reflects the
 * backend's one-workspace answer (checking / check error / setup incomplete /
 * resetting) while the account has no usable local record. It is a bare card,
 * like `GateCard`, rendered inside the centered owner-gate column and never
 * offers Create workspace.
 */

import type { ReactNode } from "react";
import { M1Button } from "./ui/M1Button";
import { M1Seal } from "./ui/M1Seal";

export type WorkspaceGateView =
  | { readonly status: "checking" }
  | { readonly status: "check-error"; readonly expired?: boolean }
  | { readonly status: "setup-incomplete"; readonly hasLocalPending: boolean }
  | { readonly status: "resetting"; readonly retryable: boolean }
  | { readonly status: "reset-create-failed" };

export interface WorkspaceGateProps {
  readonly view: WorkspaceGateView;
  readonly busy?: boolean;
  /** Re-check the backend (GET only). */
  readonly onRetryCheck: () => void;
  /** Resume the pending create or finish the reset. */
  readonly onTryAgain: () => void;
  /** Reset the workspace and start the create flow over. */
  readonly onDelete: () => void;
  /** Sign out and return to the sign-in surface; used by the expired session state. */
  readonly onSignOut?: () => void;
  /** Reset failure copy, announced inline on the gate. */
  readonly error?: string | null;
}

const TITLE_CLASS = "text-m1-display font-semibold leading-[2.125rem] tracking-[-0.022em]";
const BODY_CLASS = "max-w-[44ch] text-m1-sm text-m1-ink-2";

function Card({
  testId,
  checking,
  title,
  body,
  error,
  actions
}: {
  testId: string;
  checking: boolean;
  title: string;
  body?: string;
  error?: string | null;
  actions: ReactNode;
}) {
  return (
    <section data-testid="m1-workspace-gate" data-gate={testId} className="w-full">
      <M1Seal state={checking ? "checking" : "neutral"} size={24} />
      <h1 className={`mt-4 ${TITLE_CLASS}`}>{title}</h1>
      {body !== undefined ? (
        <div className={`mt-2 ${BODY_CLASS}`} data-testid="m1-gate-status">
          {body}
        </div>
      ) : null}
      {/* One live status region announces the gate's state changes without
          overriding the heading's semantics. */}
      <span className="m1-sr-only" role="status" data-testid="m1-gate-announcement">
        {title}
      </span>
      {error !== undefined && error !== null ? (
        <div
          role="alert"
          className="mt-4 flex items-start gap-2 text-m1-sm leading-[1.1875rem] text-m1-danger"
        >
          {error}
        </div>
      ) : null}
      {actions !== null ? (
        <div className="mt-6 flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </section>
  );
}

export function WorkspaceGate({
  view,
  busy = false,
  onRetryCheck,
  onTryAgain,
  onDelete,
  onSignOut,
  error
}: WorkspaceGateProps) {
  if (view.status === "checking") {
    return (
      <Card testId="checking" checking title="Checking your account" error={error} actions={null} />
    );
  }

  if (view.status === "check-error") {
    // An expired session always returns 401/403 to a re-check, so offering only
    // "Retry" would loop. Route the expired state to a real sign-out/sign-in.
    const signInAgain = onSignOut ?? onRetryCheck;
    return (
      <Card
        testId="check-error"
        checking={false}
        error={error}
        title={view.expired ? "Your session expired." : "Couldn't open your account."}
        body={view.expired ? "Sign in again to continue." : "Check your connection and try again."}
        actions={
          <M1Button
            type="button"
            variant="primary"
            onClick={view.expired ? signInAgain : onRetryCheck}
            disabled={busy}
          >
            {view.expired ? "Sign in again" : "Retry"}
          </M1Button>
        }
      />
    );
  }

  if (view.status === "setup-incomplete") {
    return (
      <Card
        testId="setup-incomplete"
        checking={false}
        error={error}
        title={
          view.hasLocalPending
            ? "Your setup didn't finish."
            : "Setup for this account didn't finish."
        }
        actions={
          <>
            {view.hasLocalPending ? (
              <M1Button type="button" variant="primary" onClick={onTryAgain} disabled={busy}>
                Try again
              </M1Button>
            ) : (
              <M1Button type="button" variant="primary" onClick={onRetryCheck} disabled={busy}>
                Check again
              </M1Button>
            )}
            <M1Button
              type="button"
              variant="ghost"
              className="!text-m1-danger"
              onClick={onDelete}
              disabled={busy}
            >
              Delete and start again
            </M1Button>
          </>
        }
      />
    );
  }

  if (view.status === "reset-create-failed") {
    return (
      <Card
        testId="reset-create-failed"
        checking={false}
        title="Your old account was reset, but the new one couldn't be created. Try again."
        error={error}
        actions={
          <M1Button type="button" variant="primary" onClick={onTryAgain} disabled={busy}>
            Try again
          </M1Button>
        }
      />
    );
  }

  // resetting
  return (
    <Card
      testId="resetting"
      checking
      error={error}
      title={
        view.retryable
          ? "Your account is resetting. This can take a moment."
          : "Account reset is still in progress. Check again soon."
      }
      actions={
        view.retryable ? (
          <M1Button type="button" variant="primary" onClick={onTryAgain} disabled={busy}>
            Try again
          </M1Button>
        ) : (
          <M1Button type="button" variant="primary" onClick={onRetryCheck} disabled={busy}>
            Check again
          </M1Button>
        )
      }
    />
  );
}
