import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
  type ReactNode,
  type Ref
} from "react";
import { AlertCircle, ArrowLeft, Copy, Eye, EyeOff, Loader2 } from "lucide-react";
import { AuthPageLayout } from "@/components/AuthPageLayout";
import {
  PasswordResetFailure,
  passwordResetClient,
  safePasswordResetMessage,
  type PasswordResetPort
} from "@/adapters/better-auth/http";
import {
  googleSignInClient,
  SocialUnavailableFailure,
  SOCIAL_FAILED_MESSAGE,
  SOCIAL_UNAVAILABLE_MESSAGE,
  type GoogleSignInPort
} from "@/adapters/better-auth/social";
import {
  AuthFailure,
  isInvalidCredentials,
  safeAuthMessage,
  type SignInInput,
  type SignUpInput
} from "@/ports/auth";
import {
  isInvalidNativeCredentials,
  NATIVE_STORAGE_UNAVAILABLE_MESSAGE,
  NativePasswordFailure
} from "@/adapters/native/m1PasswordSignIn";
import { NativeOAuthFailure } from "@/adapters/native/m1OAuthSignIn";
import { getPlatformType, isTauri } from "@/utils/platform";
import { openExternalUrl } from "@/utils/openUrl";
import { currentPasswordResetToken, stripPasswordResetToken } from "./passwordReset";
import {
  parseReferralCode,
  pendingReferralCode,
  type ReferralClaimOutcome
} from "./referral/attribution";
import type { M1AuthStatus, M1NativeSignInState } from "./useM1Auth";
import { M1Button } from "./ui/M1Button";
import { M1Field } from "./ui/M1Field";
import { M1IconButton } from "./ui/M1IconButton";

/** The gate is one question per screen: address, then the password it belongs to. */
type AuthStep = "email" | "password" | "create";
type AuthErrorField = "email" | "name" | "password" | "form";

export type M1NativeSignInGate = {
  readonly state: M1NativeSignInState;
  readonly userCode: string | null;
  readonly verificationUri: string | null;
  onBegin(): Promise<void>;
  onCancel(): Promise<void>;
  /** Native email and password; the shell posts without a browser. */
  onSignInWithPassword(email: string, password: string): Promise<void>;
  onSignUpWithPassword(email: string, password: string, name: string): Promise<void>;
  /** Native Google; the browser round trip returns through a deep link. */
  onSignInWithGoogle(): Promise<void>;
  /** Ends a Google handoff that is waiting for its callback. */
  onCancelGoogle(): Promise<void>;
  /** Mails a reset link; the link opens in a browser. */
  onRequestPasswordReset(email: string): Promise<void>;
};

export type M1AuthGateProps = {
  status: M1AuthStatus;
  message: string | null;
  pendingEmail: string | null;
  onSignIn(input: SignInInput): Promise<void>;
  onSignUp(input: SignUpInput): Promise<void>;
  onResend(): Promise<void>;
  onSignOut(): void;
  /** Opens the Plan page from the unentitled state, when billing is available. */
  onOpenPlans?: () => void;
  onRetry(): void;
  /** Present only in the Tauri shell; replaces the web cookie gate. */
  nativeSignIn?: M1NativeSignInGate;
  /** Test seam for the reset calls; defaults to the same-origin auth client. */
  passwordReset?: PasswordResetPort;
  /** Test seam for the Google round trip; defaults to the same-origin client. */
  googleSignIn?: GoogleSignInPort;
  /** Storybook seam: open on a specific step, with the address already typed. */
  initialStep?: AuthStep;
  initialEmail?: string;
  /** Storybook seam: render the Google handoff card or its fixed failure row. */
  initialGooglePending?: boolean;
  initialGoogleError?: string | null;
  /** Storybook seam: open the trouble disclosure on the first screen. */
  initialTroubleOpen?: boolean;
  /** Storybook seam: open the native reset card on the request or sent step. */
  initialNativeReset?: "request" | "sent";
  /** Optional copy for the verify-email holder, e.g. when returning to an invite. */
  verifyEmailDescription?: string;
  /** A code captured from the URL before this gate mounted, used to prefill. */
  capturedReferralCode?: string | null;
  /** Store platform on native phone shells; referral entry stays hidden there. */
  storePlatform?: "android" | "ios" | null;
  /** The server offers an eligible, unstarted Pro trial for this account. */
  trialEligible?: boolean;
  /** The server has enabled referral acquisition for this account. */
  referralEnabled?: boolean;
  /** Claims an optional referral code from the already signed-in unentitled gate. */
  onApplyReferralCode?: (code: string) => Promise<ReferralClaimOutcome>;
};

type ReferralApplyState =
  | "idle"
  | "applying"
  | "applied"
  | "not_applied"
  | "unauthenticated"
  | "unavailable"
  | "invalid";

function referralApplyMessage(state: ReferralApplyState): string | null {
  switch (state) {
    case "idle":
      return null;
    case "applying":
      return "Applying code…";
    case "applied":
      return "Referral code applied.";
    case "not_applied":
      return "We couldn't apply that code. You can still continue.";
    case "unauthenticated":
      return "Sign in again to apply your code.";
    case "unavailable":
      return "Couldn't apply that code right now. Try again.";
    case "invalid":
      return "Enter a valid referral code.";
  }
}

function referralEntryAvailable(storePlatform: M1AuthGateProps["storePlatform"]): boolean {
  if (storePlatform === "android" || storePlatform === "ios") return false;
  const platform = getPlatformType();
  return platform !== "ios" && platform !== "android";
}

const MIN_PASSWORD_LENGTH = 12;
// The same caps Rust enforces, so an oversize field is fixed here and never
// becomes a permanent `invalid` rejection after a round trip.
const MAX_EMAIL_LENGTH = 320;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_NAME_LENGTH = 200;
const DEVICE_UNAVAILABLE_ID = "m1-native-device-unavailable";
const ERROR_ID = "m1-auth-error";
const EMAIL_CHIP_ID = "m1-auth-email-chip";
const RESET_ERROR_ID = "m1-auth-reset-error";
const PASSWORD_HINT = "At least 12 characters.";

/**
 * The reset request's only outcome. It is identical for an address that exists
 * and one that does not, so the gate cannot be used to enumerate accounts.
 */
const RESET_SENT_COPY =
  "If an account exists for that address, we sent a link to choose a new password. Check your inbox and spam folder.";

/**
 * The native confirmation. The same for a known and an unknown address; it says
 * the link opens in a browser because a reset token cannot return to a
 * `tauri://` origin.
 */
const RESET_SENT_COPY_NATIVE =
  "If an account exists for that address, we sent a link. Open it in a browser to choose a new password. It works once and expires after a short while.";

type PasswordResetView =
  | { readonly step: "request" }
  | { readonly step: "sent"; readonly email: string }
  | { readonly step: "unavailable" }
  | { readonly step: "done"; readonly email: string | null }
  | { readonly step: "complete"; readonly token: string };

type ResetErrorField = "email" | "password" | "confirm" | "form";
/** Where a reset failure moves focus: the owning field, or the alert itself. */
type ResetFocusTarget = "error" | "status" | "field" | "email" | "password" | "confirm";

// ui-focus: a reset status is a programmatic announcement target, not a control; the live region is the indicator.
const RESET_STATUS_CLASS = "text-m1-body text-m1-ink-2 focus:!outline-none";

function openVerificationUri(uri: string): void {
  try {
    if (isTauri()) {
      void openExternalUrl(uri);
      return;
    }
  } catch {
    // Platform detection is not ready in some test and preview environments.
  }
  window.open(uri, "_blank", "noopener,noreferrer");
}

function focusIfPossible(node: HTMLElement | null): void {
  if (node && typeof node.focus === "function") node.focus();
}

function Message({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="rounded-m1-sm bg-m1-surface-2 px-3 py-2 text-m1-sm text-m1-ink-2">
      {children}
    </p>
  );
}

function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="flex items-start gap-2 rounded-m1-sm bg-m1-danger-soft px-3 py-2 text-m1-sm text-m1-danger"
    >
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/**
 * The official Google "G". It is a Google LLC trademark, used unmodified to
 * identify Google sign-in under the branding guidelines:
 * https://developers.google.com/identity/branding-guidelines
 * The mark is not covered by the repository licence; see THIRD_PARTY_NOTICES.md.
 */
function GoogleMark() {
  return (
    <img
      src="/google-g.svg"
      alt=""
      width={18}
      height={18}
      draggable={false}
      className="h-[18px] w-[18px] shrink-0"
    />
  );
}

/**
 * The one form error row: announced, programmatically focusable, and the target
 * a failing field points at with `aria-describedby`. It returns the element
 * directly so the row has a single host node and one definition.
 *
 * `alert` is true only when no field owns the failure. A field error is already
 * announced by the field it describes once focus lands there; an `alert` role on
 * the same node would say it twice, and once more for a field the user is not in.
 */
function formError(
  id: string,
  message: string,
  ref: Ref<HTMLParagraphElement>,
  alert: boolean
): ReactElement {
  return (
    <p
      id={id}
      ref={ref}
      tabIndex={-1}
      role={alert ? "alert" : undefined}
      className="flex items-start gap-2 text-m1-sm text-m1-danger"
    >
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

/**
 * A text action. `sm` is the inline target beside a field: 24px where the
 * pointer is fine, 44px on a touch layout, because the row it sits in is the
 * only thing a thumb can hit and the control sits above the field, not beside
 * a reachable edge. `md` is the 44px target used for navigation between gate
 * states.
 */
const TextButton = forwardRef<
  HTMLButtonElement,
  {
    children: ReactNode;
    onClick(): void;
    disabled?: boolean;
    ariaLabel: string;
    ariaExpanded?: boolean;
    ariaControls?: string;
    testId?: string;
    size?: "sm" | "md";
  }
>(function TextButton(
  { children, onClick, disabled, ariaLabel, ariaExpanded, ariaControls, testId, size = "md" },
  ref
) {
  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      className={`inline-flex items-center justify-start rounded-m1-xs text-m1-body font-medium text-m1-ink-3 underline decoration-m1-ink-3 decoration-1 underline-offset-4 transition-colors duration-120 ease-m1-out hover:text-m1-ink hover:decoration-m1-ink disabled:text-m1-disabled-ink ${
        size === "sm" ? "min-h-6 [@media(hover:none)]:min-h-11" : "min-h-11"
      }`}
    >
      {children}
    </button>
  );
});

/** The address the password belongs to, shown as a static chip on step two. */
function EmailChip({ email }: { email: string }) {
  return (
    <p
      id={EMAIL_CHIP_ID}
      data-testid="m1-auth-email-chip"
      className="max-w-full text-m1-body font-medium leading-6 text-m1-ink-2 underline decoration-m1-line decoration-1 underline-offset-4"
    >
      <span className="block truncate">{email}</span>
    </p>
  );
}

/** The rule between the email action and the one alternate door. */
function OrDivider() {
  return (
    <div aria-hidden="true" className="flex items-center gap-3 text-m1-sm text-m1-ink-3">
      <span className="h-px flex-1 bg-m1-line" />
      <span>or</span>
      <span className="h-px flex-1 bg-m1-line" />
    </div>
  );
}

/** Returns to the address step without losing what was typed. */
function BackButton({ onClick, disabled }: { onClick(): void; disabled?: boolean }) {
  return (
    <M1Button
      type="button"
      variant="ghost"
      size="lg"
      className="-ml-2 w-fit px-2"
      onClick={onClick}
      disabled={disabled}
      aria-label="Back to email"
    >
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      Back
    </M1Button>
  );
}

/**
 * The Google handoff is a place to wait, not a button with a changing label.
 * A 44px Cancel sits under the status so a stuck browser leg is never a
 * five-minute silence.
 */
const GoogleWaitCard = forwardRef<HTMLButtonElement, { onCancel(): void }>(function GoogleWaitCard(
  { onCancel },
  ref
) {
  return (
    <div className="grid gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4">
      <p role="status" aria-live="polite" className="m1-sr-only">
        Waiting for Google sign-in to finish in your browser.
      </p>
      <div className="flex items-center gap-3">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-m1-ink-3" aria-hidden="true" />
        <p className="text-m1-sm font-medium text-m1-ink">Finish in your browser</p>
      </div>
      <p className="text-m1-sm leading-5 text-m1-ink-2">
        Your browser is open. Come back here when you approve.
      </p>
      <M1Button
        ref={ref}
        type="button"
        variant="secondary"
        size="lg"
        className="w-full h-11 justify-center sm:h-11"
        onClick={onCancel}
        aria-label="Cancel Google sign-in"
      >
        Cancel
      </M1Button>
    </div>
  );
});

/**
 * The tertiary door for the two cases the first screen does not carry: a
 * device grant (shell only) and the note that password reset finishes in the
 * browser. It collapses, so neither is an eighth control on the landing.
 */
function TroubleSigningIn({
  open,
  onToggle,
  children
}: {
  open: boolean;
  onToggle(): void;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-3">
      <TextButton
        ariaLabel="Trouble signing in?"
        ariaExpanded={open}
        ariaControls={open ? "m1-auth-trouble" : undefined}
        onClick={onToggle}
      >
        Trouble signing in?
      </TextButton>
      {open && (
        <div id="m1-auth-trouble" className="grid gap-3 rounded-m1-sm bg-m1-surface-2 p-3">
          <p className="text-m1-sm leading-5 text-m1-ink-2">
            Password reset completes in the browser.
          </p>
          {children}
        </div>
      )}
    </div>
  );
}

/** A 1px line that reads as work in progress; static under reduced motion. */
function ProgressLine({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="m1-progress-line"
      className={`block h-px w-full overflow-hidden bg-m1-line ${className ?? ""}`}
    >
      <span className="block h-px w-1/3 bg-m1-signal motion-safe:animate-pulse" />
    </span>
  );
}

/** A 1px highlight that sweeps the width of its track; static under reduced motion. */
function SweepLine() {
  return (
    <span aria-hidden="true" className="relative block h-px w-full overflow-hidden bg-m1-line">
      <span className="absolute inset-y-0 left-0 w-full -translate-x-full bg-m1-signal motion-safe:animate-shimmer" />
    </span>
  );
}

function AuthLoadingSkeleton() {
  return (
    <AuthPageLayout
      variant="split"
      testId="m1-auth-state-loading"
      title="Sign in"
      footerAlign="center"
    >
      <div role="status" aria-live="polite" className="grid gap-5">
        <span className="m1-sr-only">Restoring your session</span>
        <ProgressLine />
        <div aria-hidden="true" className="grid gap-4 motion-safe:animate-pulse">
          <div className="grid gap-1.5">
            <div className="h-4 w-16 rounded-m1-sm bg-m1-surface-2" />
            <div className="h-[3.375rem] rounded-m1-md bg-m1-surface-2" />
          </div>
          <div className="h-[3.375rem] rounded-m1-md bg-m1-surface-2" />
        </div>
      </div>
    </AuthPageLayout>
  );
}

export function M1AuthGate({
  status,
  message,
  pendingEmail,
  onSignIn,
  onSignUp,
  onResend,
  onSignOut,
  onOpenPlans,
  onRetry,
  nativeSignIn,
  passwordReset = passwordResetClient,
  googleSignIn = googleSignInClient,
  initialStep,
  initialEmail,
  initialGooglePending = false,
  initialGoogleError = null,
  initialTroubleOpen = false,
  initialNativeReset,
  verifyEmailDescription,
  capturedReferralCode,
  storePlatform = null,
  trialEligible = false,
  referralEnabled = false,
  onApplyReferralCode
}: M1AuthGateProps) {
  const showReferralEntry = referralEntryAvailable(storePlatform);
  // The unentitled gate claims directly for the signed-in account, so it must
  // not prefill from a pending code left by an earlier signed-out visitor.
  const initialPendingReferral = status === "unentitled" ? null : pendingReferralCode.peek();
  const [step, setStep] = useState<AuthStep>(initialStep ?? "email");
  const [email, setEmail] = useState(initialEmail ?? "");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<AuthErrorField>("form");
  const [errorNonce, setErrorNonce] = useState(0);
  const [showPassword, setShowPassword] = useState(false);
  // Offered only after the service rejects the credentials, never by probing
  // whether the address exists. Choosing it keeps the address already typed.
  const [canCreate, setCanCreate] = useState(false);
  const [troubleOpen, setTroubleOpen] = useState(initialTroubleOpen);
  const [referralOpen, setReferralOpen] = useState(
    () => parseReferralCode(capturedReferralCode) !== null || initialPendingReferral !== null
  );
  const [referralCode, setReferralCode] = useState(
    () => parseReferralCode(capturedReferralCode) ?? initialPendingReferral ?? ""
  );
  const [referralApplyState, setReferralApplyState] = useState<ReferralApplyState>("idle");
  const referralEdited = useRef(false);
  // The Google leg is separate from the password form: it has its own pending
  // flag and its own error row, so it never sets the form's error nonce or
  // moves focus into the form.
  const [googlePending, setGooglePending] = useState(initialGooglePending);
  const [googleError, setGoogleError] = useState<string | null>(initialGoogleError);
  // A reset link lands on the web origin with the token in the query string.
  // The read is pure, so a StrictMode double render keeps the same token.
  const [reset, setReset] = useState<PasswordResetView | null>(() => {
    const token = currentPasswordResetToken();
    return token === null ? null : { step: "complete", token };
  });
  const errorRef = useRef<HTMLParagraphElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const googleButtonRef = useRef<HTMLButtonElement | null>(null);
  const googleCancelRef = useRef<HTMLButtonElement | null>(null);
  const googleAttempt = useRef(0);
  const googleWasPending = useRef(false);
  const googleMounted = useRef(false);
  const passwordToggled = useRef(false);
  const resetWasOpen = useRef(false);
  const lastStep = useRef<AuthStep>(step);

  // A validation error moves focus to the field it is about, so the field can
  // be fixed in place and Tab moves on to the next control. A form-level
  // failure has no field to blame, so the alert row is the target instead.
  // `errorNonce` makes a repeated identical error move focus again.
  useEffect(() => {
    if (errorNonce === 0) return;
    const target =
      errorField === "email"
        ? emailRef.current
        : errorField === "name"
          ? nameRef.current
          : errorField === "password"
            ? passwordRef.current
            : errorRef.current;
    focusIfPossible(target);
  }, [errorNonce, errorField]);

  // Closing the reset card must not drop focus to the document. The field of
  // the step the card came from is the target it returned to.
  useEffect(() => {
    if (reset !== null) {
      resetWasOpen.current = true;
      return;
    }
    if (!resetWasOpen.current) return;
    resetWasOpen.current = false;
    focusIfPossible(
      step === "email"
        ? emailRef.current
        : step === "create"
          ? nameRef.current
          : passwordRef.current
    );
  }, [reset, step]);

  // Revealing the password must not move the caret out of the field. React
  // swaps `type` on the same input, so focus is restored after that commit.
  useEffect(() => {
    if (passwordToggled.current) focusIfPossible(passwordRef.current);
  }, [showPassword]);

  // A step is a new question, so the control that answers it takes focus.
  useEffect(() => {
    if (lastStep.current === step) return;
    lastStep.current = step;
    focusIfPossible(
      step === "email"
        ? emailRef.current
        : step === "create"
          ? nameRef.current
          : passwordRef.current
    );
  }, [step]);

  // The wait card replaces the Google button, so focus moves to its Cancel and
  // back to the button once the attempt ends. A story that opens already
  // waiting does not steal focus.
  useEffect(() => {
    if (!googleMounted.current) {
      googleMounted.current = true;
      return;
    }
    if (googlePending) {
      googleWasPending.current = true;
      focusIfPossible(googleCancelRef.current);
      return;
    }
    if (!googleWasPending.current) return;
    googleWasPending.current = false;
    focusIfPossible(googleButtonRef.current);
  }, [googlePending]);

  function fail(next: string, field: AuthErrorField = "form"): void {
    setError(next);
    setErrorField(field);
    setErrorNonce((nonce) => nonce + 1);
  }

  /**
   * Clears the form error row and the state that addresses it, so a later
   * failure starts from a clean target instead of inheriting the last one.
   */
  function clearFormError(): void {
    setError(null);
    setErrorField("form");
    setErrorNonce(0);
  }

  /**
   * Moves to another question. The address survives; the password and any
   * answer that belonged to the previous step do not.
   */
  function goToStep(next: AuthStep): void {
    setStep(next);
    setPassword("");
    setName("");
    setShowPassword(false);
    setCanCreate(false);
    clearFormError();
    setGoogleError(null);
  }

  function togglePassword(): void {
    passwordToggled.current = true;
    setShowPassword((value) => !value);
  }

  // A URL capture can finish after the gate's first render. Prefill only while
  // the field is untouched, so a typed or cleared code is never overwritten.
  useEffect(() => {
    const code = parseReferralCode(capturedReferralCode);
    if (code === null || referralEdited.current) return;
    setReferralCode(code);
    setReferralOpen(true);
  }, [capturedReferralCode]);

  function updateReferralCode(value: string): void {
    referralEdited.current = true;
    setReferralCode(value);
    setReferralApplyState("idle");
  }

  async function applyUnentitledReferral(): Promise<void> {
    if (pending || referralApplyState === "applying") return;
    const code = parseReferralCode(referralCode);
    if (code === null) {
      setReferralApplyState("invalid");
      return;
    }
    if (onApplyReferralCode === undefined) {
      setReferralApplyState("unavailable");
      return;
    }
    setReferralApplyState("applying");
    try {
      const outcome = await onApplyReferralCode(code);
      switch (outcome.kind) {
        case "applied":
          setReferralApplyState("applied");
          setReferralCode("");
          break;
        case "not_applied":
          setReferralApplyState("not_applied");
          break;
        case "unauthenticated":
          setReferralApplyState("unauthenticated");
          break;
        case "invalid":
          setReferralApplyState("invalid");
          break;
        case "none":
        case "unavailable":
          setReferralApplyState("unavailable");
          break;
      }
    } catch {
      setReferralApplyState("unavailable");
    }
  }

  /** Writes an edited optional code in memory before any path leaves this page. */
  function commitReferralCodeValue(value: string): string | null {
    if (!showReferralEntry) return null;
    const code = parseReferralCode(value);
    if (code !== null) pendingReferralCode.store(code);
    else pendingReferralCode.clear();
    return code;
  }

  /** Writes the optional code in memory before any auth path leaves this page. */
  function commitReferralCode(): string | null {
    return commitReferralCodeValue(referralCode);
  }

  /**
   * Hands the page to the auth service, which hands it to Google. The button
   * resolves only after the navigation has started, so the only outcome this
   * side can report is a failed start.
   */
  async function startGoogle(): Promise<void> {
    if (pending || googlePending) return;
    const attempt = googleAttempt.current + 1;
    googleAttempt.current = attempt;
    const code = commitReferralCode();
    setGooglePending(true);
    clearFormError();
    setGoogleError(null);
    try {
      await googleSignIn.begin(code === null ? undefined : { referralCode: code });
    } catch (failure) {
      // A cancelled attempt must not paint over a newer one.
      if (googleAttempt.current !== attempt) return;
      setGoogleError(
        failure instanceof SocialUnavailableFailure
          ? SOCIAL_UNAVAILABLE_MESSAGE
          : SOCIAL_FAILED_MESSAGE
      );
    } finally {
      // A cancelled attempt must not clear the card for a newer one.
      if (googleAttempt.current === attempt) setGooglePending(false);
    }
  }

  function cancelGoogle(): void {
    // The web leg owns the navigation, so this side can only stop waiting.
    // Whatever the browser does next stands; the row is no longer ours.
    googleAttempt.current += 1;
    setGooglePending(false);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending) return;

    const trimmedEmail = email.trim();

    if (step === "email") {
      if (trimmedEmail === "") {
        fail("Enter your email address.", "email");
        return;
      }
      if (!looksLikeEmail(trimmedEmail)) {
        fail("Enter a valid email address.", "email");
        return;
      }
      setEmail(trimmedEmail);
      goToStep("password");
      return;
    }

    const trimmedName = name.trim();

    if (password === "") {
      fail(step === "create" ? "Enter a password." : "Enter your password.", "password");
      return;
    }
    if (step === "create" && trimmedName === "") {
      fail("Enter your name.", "name");
      return;
    }
    if (step === "create" && password.length < MIN_PASSWORD_LENGTH) {
      fail("Use a password of at least 12 characters.", "password");
      return;
    }

    commitReferralCode();

    setPending(true);
    setError(null);
    setGoogleError(null);
    setCanCreate(false);

    try {
      if (step === "create") {
        await onSignUp({ email: trimmedEmail, password, name: trimmedName });
      } else {
        await onSignIn({ email: trimmedEmail, password });
      }
    } catch (failure) {
      const code = failure instanceof AuthFailure ? failure.code : "unknown";
      fail(safeAuthMessage(code));
      // A generic credential failure may mean the address has no account. The
      // shell never asks the service which, so the way forward is an offer.
      if (step === "password" && isInvalidCredentials(failure)) setCanCreate(true);
    } finally {
      setPassword("");
      setName("");
      setPending(false);
    }
  }

  if (status === "loading") {
    return <AuthLoadingSkeleton />;
  }

  // A reset link wins over every settled auth status. An unverified,
  // unentitled or unreachable account is exactly the person who cannot sign in
  // and needs the reset, and the native shell cannot reach the same-origin auth
  // service at all, so it hands the link back instead of dropping it. It sits
  // after `loading` so a signed-in visitor does not see the reset card flash
  // before the session restores.
  if (reset !== null) {
    if (nativeSignIn) {
      return <NativeResetHandoffCard />;
    }
    return (
      <PasswordResetCard
        initial={reset}
        client={passwordReset}
        defaultEmail={email}
        onTokenSpent={stripPasswordResetToken}
        onClose={(nextEmail) => {
          stripPasswordResetToken();
          if (nextEmail !== undefined) setEmail(nextEmail);
          setReset(null);
        }}
      />
    );
  }

  if (status === "verify-email") {
    return (
      <VerifyEmailCard
        email={pendingEmail}
        onResend={onResend}
        onBack={onRetry}
        description={verifyEmailDescription}
      />
    );
  }

  if (status === "unentitled") {
    return (
      <AuthPageLayout
        variant="split"
        testId="m1-auth-state-unentitled"
        title="This needs a paid plan."
        description="Choose a plan to continue."
      >
        {onOpenPlans === undefined ? null : (
          <M1Button
            type="button"
            size="lg"
            className="w-full"
            data-testid="m1-auth-plans"
            onClick={onOpenPlans}
          >
            See plans
          </M1Button>
        )}
        {trialEligible && onOpenPlans !== undefined ? (
          <div className="flex justify-center">
            <TextButton ariaLabel="See Pro trial" testId="m1-auth-pro-trial" onClick={onOpenPlans}>
              See Pro trial
            </TextButton>
          </div>
        ) : null}
        {referralEnabled && showReferralEntry ? (
          <div className="grid gap-2">
            <div className="flex justify-center">
              <TextButton
                size="sm"
                ariaLabel="Have a referral code?"
                ariaExpanded={referralOpen}
                ariaControls={referralOpen ? "m1-auth-referral-code" : undefined}
                onClick={() => setReferralOpen((value) => !value)}
                disabled={pending}
              >
                Have a referral code?
              </TextButton>
            </div>
            {referralOpen ? (
              <div className="grid gap-2">
                <M1Field
                  id="m1-auth-referral-code"
                  label="Referral code"
                  variant="rule"
                  type="text"
                  name="referral_code"
                  autoComplete="off"
                  spellCheck={false}
                  hint="We'll apply it to this account."
                  value={referralCode}
                  onChange={(event) => updateReferralCode(event.target.value)}
                  disabled={pending || referralApplyState === "applying"}
                />
                <M1Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  data-testid="m1-auth-referral-apply"
                  onClick={() => void applyUnentitledReferral()}
                  disabled={
                    pending ||
                    referralApplyState === "applying" ||
                    parseReferralCode(referralCode) === null
                  }
                >
                  Apply code
                </M1Button>
                {referralApplyMessage(referralApplyState) === null ? null : (
                  <p
                    role="status"
                    data-testid="m1-auth-referral-result"
                    className="text-m1-sm leading-5 text-m1-ink-2"
                  >
                    {referralApplyMessage(referralApplyState)}
                  </p>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
        <M1Button
          type="button"
          variant="secondary"
          size="lg"
          className="w-full"
          onClick={() => {
            pendingReferralCode.clear();
            onSignOut();
          }}
          aria-label="Sign out"
        >
          Sign out
        </M1Button>
      </AuthPageLayout>
    );
  }

  if (status === "unavailable") {
    return (
      <AuthPageLayout
        variant="split"
        testId="m1-auth-state-unavailable"
        title="Can't reach Cottage"
        description={message ?? "Check your connection and try again."}
      >
        <M1Button
          type="button"
          size="lg"
          className="w-full"
          onClick={onRetry}
          aria-label="Try again"
        >
          Try again
        </M1Button>
      </AuthPageLayout>
    );
  }

  if (nativeSignIn) {
    return (
      <NativeAuthCard
        message={message}
        initialStep={step}
        initialEmail={email}
        initialTroubleOpen={initialTroubleOpen}
        initialReset={initialNativeReset}
        referralOpen={referralOpen}
        referralCode={referralCode}
        showReferralEntry={showReferralEntry}
        onToggleReferral={() => setReferralOpen((value) => !value)}
        onReferralCodeChange={updateReferralCode}
        onCommitReferral={commitReferralCode}
        {...nativeSignIn}
      />
    );
  }

  const signingUp = step === "create";
  // Every error belongs to exactly one field. Only that field is described by
  // the row, so a password focus never announces an email problem. A
  // form-level failure is announced by the row's own `role` and is attached to
  // no field at all.
  const describedBy = (field: AuthErrorField): string | undefined =>
    error !== null && errorField === field ? ERROR_ID : undefined;
  // The account being entered is part of the field's name, not a sibling the
  // reader has to remember.
  const describedByWithEmail = (field: AuthErrorField): string | undefined =>
    [describedBy(field), step === "email" ? undefined : EMAIL_CHIP_ID].filter(Boolean).join(" ") ||
    undefined;
  const title =
    step === "create"
      ? "Create your account"
      : step === "password"
        ? "Enter your password"
        : "Sign in";
  const submitLabel = signingUp ? "Create account" : step === "password" ? "Sign in" : "Continue";
  const pendingLabel = signingUp ? "Creating account…" : "Signing in…";

  return (
    <AuthPageLayout
      variant="split"
      testId="m1-auth-state-signed-out"
      title={title}
      footerAlign="center"
    >
      <div className="grid gap-6">
        {message && <Message>{message}</Message>}
        {/* The Google row is about the action it belongs to, so its fixed
            failure copy sits above the form rather than inside a control. */}
        {googleError && <ErrorText>{googleError}</ErrorText>}

        {step !== "email" && (
          <div className="grid gap-4">
            <BackButton onClick={() => goToStep("email")} disabled={pending || googlePending} />
            <EmailChip email={email} />
          </div>
        )}

        <form
          data-testid="m1-auth-form"
          onSubmit={(event) => void submit(event)}
          noValidate
          className="grid gap-4"
        >
          {step === "email" && (
            <M1Field
              ref={emailRef}
              id="m1-auth-email"
              label="Email"
              variant="rule"
              type="email"
              name="email"
              autoComplete="username"
              placeholder="you@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              disabled={pending}
              required
              aria-invalid={error !== null && errorField === "email" ? true : undefined}
              aria-describedby={describedBy("email")}
            />
          )}

          {signingUp && (
            <M1Field
              ref={nameRef}
              id="m1-auth-name"
              label="Name"
              variant="rule"
              type="text"
              name="name"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={pending}
              required
              aria-invalid={error !== null && errorField === "name" ? true : undefined}
              aria-describedby={describedByWithEmail("name")}
            />
          )}

          {step !== "email" && (
            <M1Field
              ref={passwordRef}
              id="m1-auth-password"
              label="Password"
              variant="rule"
              labelTrailing={
                signingUp ? undefined : (
                  <TextButton
                    size="sm"
                    ariaLabel="Forgot password?"
                    onClick={() => setReset({ step: "request" })}
                    disabled={pending}
                  >
                    Forgot password?
                  </TextButton>
                )
              }
              type={showPassword ? "text" : "password"}
              name="password"
              autoComplete={signingUp ? "new-password" : "current-password"}
              minLength={signingUp ? MIN_PASSWORD_LENGTH : undefined}
              hint={signingUp ? PASSWORD_HINT : undefined}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={pending}
              required
              aria-invalid={error !== null && errorField === "password" ? true : undefined}
              aria-describedby={describedByWithEmail("password")}
              trailing={
                <M1IconButton
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  aria-pressed={showPassword}
                  aria-controls="m1-auth-password"
                  onClick={togglePassword}
                  onMouseDown={(event) => event.preventDefault()}
                  disabled={pending}
                >
                  {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                  {/*
                   * The name is also a hidden text node, not only `aria-label`.
                   * On Android the accessibility tree drops `aria-label` on a
                   * control that carries `aria-pressed`, leaving the node
                   * unnamed; text content still reaches it, so the button keeps
                   * its name there while `aria-label` stays the label browsers
                   * and screen readers use.
                   */}
                  <span className="m1-sr-only">
                    {showPassword ? "Hide password" : "Show password"}
                  </span>
                </M1IconButton>
              }
            />
          )}

          {showReferralEntry && (
            <div className="grid gap-2">
              <div className="flex justify-center">
                <TextButton
                  size="sm"
                  ariaLabel="Have a referral code?"
                  ariaExpanded={referralOpen}
                  ariaControls={referralOpen ? "m1-auth-referral-code" : undefined}
                  onClick={() => setReferralOpen((value) => !value)}
                  disabled={pending}
                >
                  Have a referral code?
                </TextButton>
              </div>
              {referralOpen && (
                <M1Field
                  id="m1-auth-referral-code"
                  label="Referral code"
                  variant="rule"
                  type="text"
                  name="referral_code"
                  autoComplete="off"
                  spellCheck={false}
                  hint="You can add it after signing in too."
                  value={referralCode}
                  onChange={(event) => updateReferralCode(event.target.value)}
                  disabled={pending}
                />
              )}
            </div>
          )}

          {error && formError(ERROR_ID, error, errorRef, errorField === "form")}

          <M1Button
            type="submit"
            size="lg"
            disabled={pending || googlePending}
            className="h-[3.375rem] w-full text-m1-body sm:h-[3.375rem]"
            aria-label={submitLabel}
          >
            {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
            {pending ? pendingLabel : submitLabel}
          </M1Button>

          {canCreate && step === "password" && (
            <div className="flex justify-center">
              <TextButton
                ariaLabel="Create an account instead"
                onClick={() => goToStep("create")}
                disabled={pending}
              >
                Create an account instead
              </TextButton>
            </div>
          )}
        </form>

        {step === "email" && (
          <div className="grid gap-4">
            {googlePending ? (
              <GoogleWaitCard ref={googleCancelRef} onCancel={cancelGoogle} />
            ) : (
              <>
                <OrDivider />
                <M1Button
                  ref={googleButtonRef}
                  type="button"
                  variant="secondary"
                  size="lg"
                  className="h-[3.375rem] w-full justify-center gap-2.5 text-m1-body sm:h-[3.375rem]"
                  onClick={() => void startGoogle()}
                  disabled={pending}
                >
                  <GoogleMark />
                  Continue with Google
                </M1Button>
              </>
            )}

            <TroubleSigningIn open={troubleOpen} onToggle={() => setTroubleOpen((value) => !value)}>
              <p className="text-m1-sm leading-5 text-m1-ink-3">
                Continue with your email, then choose Forgot password.
              </p>
            </TroubleSigningIn>
          </div>
        )}
      </div>
    </AuthPageLayout>
  );
}

/**
 * The reset half of the gate. It owns its own fields because a reset is not a
 * sign-in attempt: nothing here may establish a session, and the completion
 * step carries a single-use token instead of a password.
 */
function PasswordResetCard({
  initial,
  client,
  onClose,
  onTokenSpent,
  native = false,
  defaultEmail = ""
}: {
  initial: PasswordResetView;
  client: PasswordResetPort;
  onClose(email?: string): void;
  /** Called once the token can never be used again. */
  onTokenSpent(): void;
  /** The shell cannot receive the reset token back; the link opens in a browser. */
  native?: boolean;
  /** Seeds the request field, for example with the address already typed. */
  defaultEmail?: string;
}) {
  const [view, setView] = useState<PasswordResetView>(initial);
  const [email, setEmail] = useState(defaultEmail);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<ResetErrorField>("form");
  const [tokenRejected, setTokenRejected] = useState(false);
  // Focus is keyed to the state that was just rendered, not to a counter that
  // stays set after an error. A successful send after a failed one must move
  // focus to the status, not leave it on the submit button. A field error
  // names its own target, so the field can be corrected in place.
  const [focusRequest, setFocusRequest] = useState<{
    target: ResetFocusTarget;
    nonce: number;
  }>({
    target: "field",
    nonce: 0
  });
  const errorRef = useRef<HTMLParagraphElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const confirmRef = useRef<HTMLInputElement | null>(null);
  const statusRef = useRef<HTMLParagraphElement | null>(null);

  function requestFocus(target: ResetFocusTarget): void {
    setFocusRequest((current) => ({ target, nonce: current.nonce + 1 }));
  }

  useEffect(() => {
    if (focusRequest.target === "error") {
      focusIfPossible(errorRef.current);
      return;
    }
    if (focusRequest.target === "status") {
      focusIfPossible(statusRef.current);
      return;
    }
    if (focusRequest.target === "email") {
      focusIfPossible(emailRef.current);
      return;
    }
    if (focusRequest.target === "password") {
      focusIfPossible(passwordRef.current);
      return;
    }
    if (focusRequest.target === "confirm") {
      focusIfPossible(confirmRef.current);
      return;
    }
    focusIfPossible(view.step === "complete" ? passwordRef.current : emailRef.current);
  }, [focusRequest, view.step]);

  function fail(next: string, field: ResetErrorField = "form"): void {
    setError(next);
    setErrorField(field);
    requestFocus(field === "form" ? "error" : field);
  }

  async function submitRequest(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending) return;

    const trimmedEmail = email.trim();
    if (trimmedEmail === "") {
      fail("Enter your email address.", "email");
      return;
    }
    if (!looksLikeEmail(trimmedEmail)) {
      fail("Enter a valid email address.", "email");
      return;
    }

    setPending(true);
    setError(null);

    try {
      await client.requestPasswordReset({ email: trimmedEmail });
      setView({ step: "sent", email: trimmedEmail });
      requestFocus("status");
    } catch (failure) {
      // Only outcomes that are independent of the address get their own copy.
      // Every other backend answer becomes the neutral confirmation, so a
      // registered address and an unknown one stay indistinguishable.
      if (failure instanceof PasswordResetFailure) {
        if (failure.code === "RATE_LIMITED" || failure.code === "network") {
          fail(safePasswordResetMessage(failure.code));
        } else if (failure.code === "RESET_PASSWORD_DISABLED") {
          setView({ step: "unavailable" });
          requestFocus("status");
        } else {
          setView({ step: "sent", email: trimmedEmail });
          requestFocus("status");
        }
      } else {
        setView({ step: "sent", email: trimmedEmail });
        requestFocus("status");
      }
    } finally {
      setPending(false);
    }
  }

  async function submitComplete(event: FormEvent<HTMLFormElement>, token: string): Promise<void> {
    event.preventDefault();
    if (pending) return;

    if (password === "") {
      fail("Enter a new password.", "password");
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      fail(safeAuthMessage("PASSWORD_TOO_SHORT"), "password");
      return;
    }
    if (confirm !== password) {
      fail("Passwords don't match.", "confirm");
      return;
    }

    setPending(true);
    setError(null);

    try {
      await client.resetPassword({ token, newPassword: password });
      setPassword("");
      setConfirm("");
      onTokenSpent();
      setView({ step: "done", email: null });
      requestFocus("status");
    } catch (failure) {
      const code = failure instanceof PasswordResetFailure ? failure.code : "unknown";
      if (code === "INVALID_TOKEN") {
        setTokenRejected(true);
        onTokenSpent();
      }
      fail(safePasswordResetMessage(code));
    } finally {
      setPending(false);
    }
  }

  if (view.step === "sent") {
    return (
      <AuthPageLayout variant="split" testId="m1-auth-state-reset-sent" title="Check your email">
        <p ref={statusRef} tabIndex={-1} role="status" className={RESET_STATUS_CLASS}>
          {native ? RESET_SENT_COPY_NATIVE : RESET_SENT_COPY}
        </p>
        <TextButton ariaLabel="Back to sign in" onClick={() => onClose(view.email)}>
          Back to sign in
        </TextButton>
      </AuthPageLayout>
    );
  }

  if (view.step === "unavailable") {
    return (
      <AuthPageLayout
        variant="split"
        testId="m1-auth-state-reset-unavailable"
        title="Password reset isn't available"
      >
        <p ref={statusRef} tabIndex={-1} role="status" className={RESET_STATUS_CLASS}>
          This service can't send reset email right now. Try again later.
        </p>
        <TextButton ariaLabel="Back to sign in" onClick={() => onClose()}>
          Back to sign in
        </TextButton>
      </AuthPageLayout>
    );
  }

  if (view.step === "done") {
    return (
      <AuthPageLayout variant="split" testId="m1-auth-state-reset-done" title="Password changed">
        <p ref={statusRef} tabIndex={-1} role="status" className={RESET_STATUS_CLASS}>
          Sign in with your new password.
        </p>
        <TextButton
          ariaLabel="Sign in"
          onClick={() => onClose(view.email === null ? undefined : view.email)}
        >
          Sign in
        </TextButton>
      </AuthPageLayout>
    );
  }

  if (view.step === "complete") {
    // The row describes only the field the error belongs to, so focusing the
    // confirmation never announces a password problem (or the reverse).
    const describedBy = (field: ResetErrorField): string | undefined =>
      error !== null && errorField === field ? RESET_ERROR_ID : undefined;

    return (
      <AuthPageLayout
        variant="split"
        testId="m1-auth-state-reset-complete"
        title="Choose a new password"
        description="Pick a password of at least 12 characters. This signs out every other device."
      >
        <form
          data-testid="m1-auth-reset-complete-form"
          onSubmit={(event) => void submitComplete(event, view.token)}
          noValidate
          className="grid gap-4"
        >
          <M1Field
            ref={passwordRef}
            id="m1-auth-reset-password"
            label="New password"
            variant="rule"
            type="password"
            name="new-password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD_LENGTH}
            hint={PASSWORD_HINT}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={pending}
            required
            aria-invalid={error !== null && errorField === "password" ? true : undefined}
            aria-describedby={describedBy("password")}
          />

          <M1Field
            ref={confirmRef}
            id="m1-auth-reset-confirm"
            label="Confirm new password"
            variant="rule"
            type="password"
            name="confirm-password"
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            disabled={pending}
            required
            aria-invalid={error !== null && errorField === "confirm" ? true : undefined}
            aria-describedby={describedBy("confirm")}
          />

          {error && formError(RESET_ERROR_ID, error, errorRef, errorField === "form")}

          <M1Button
            type="submit"
            size="lg"
            className="w-full h-11 border-b border-m1-signal-hover text-m1-body sm:h-11"
            disabled={pending}
            aria-label="Set new password"
          >
            {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
            {pending ? "Saving…" : "Set new password"}
          </M1Button>
        </form>

        {tokenRejected && (
          <TextButton
            ariaLabel="Request a new link"
            onClick={() => {
              setTokenRejected(false);
              setError(null);
              setView({ step: "request" });
              requestFocus("field");
            }}
          >
            Request a new link
          </TextButton>
        )}

        <TextButton ariaLabel="Back to sign in" onClick={() => onClose()}>
          Back to sign in
        </TextButton>
      </AuthPageLayout>
    );
  }

  const describedBy = error !== null && errorField === "email" ? RESET_ERROR_ID : undefined;

  return (
    <AuthPageLayout
      variant="split"
      testId="m1-auth-state-reset-request"
      title="Reset your password"
      description="Enter the email for your account and we'll send a link to choose a new password."
    >
      <form
        data-testid="m1-auth-reset-form"
        onSubmit={(event) => void submitRequest(event)}
        noValidate
        className="grid gap-4"
      >
        <M1Field
          ref={emailRef}
          id="m1-auth-reset-email"
          label="Email"
          variant="rule"
          type="email"
          name="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={pending}
          required
          aria-invalid={error !== null && errorField === "email" ? true : undefined}
          aria-describedby={describedBy}
        />

        {error && formError(RESET_ERROR_ID, error, errorRef, errorField === "form")}

        <M1Button
          type="submit"
          size="lg"
          className="w-full h-11 border-b border-m1-signal-hover text-m1-body sm:h-11"
          disabled={pending}
          aria-label="Send reset link"
        >
          {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          {pending ? "Sending…" : "Send reset link"}
        </M1Button>
      </form>

      <TextButton ariaLabel="Back to sign in" onClick={() => onClose()}>
        Back to sign in
      </TextButton>
    </AuthPageLayout>
  );
}

/**
 * A shape check, not validation: the service decides. It only rejects the
 * obvious typos (`a@b@c`, a missing domain, whitespace) so they do not look
 * like a send that silently succeeded.
 */
function looksLikeEmail(value: string): boolean {
  if (/\s/.test(value)) return false;
  const parts = value.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return (
    local.length > 0 &&
    domain.includes(".") &&
    !domain.startsWith(".") &&
    !domain.endsWith(".") &&
    !domain.includes("..")
  );
}

/**
 * The native shell runs at a `tauri://` origin, so it cannot present the
 * same-origin cookie the reset call needs. The token stays in the URL — it is
 * deliberately not taken here — and the user completes the reset in a browser.
 */
function NativeResetHandoffCard() {
  const statusRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    focusIfPossible(statusRef.current);
  }, []);

  return (
    <AuthPageLayout
      variant="split"
      testId="m1-auth-state-reset-native"
      title="Reset your password"
      description="Password reset happens in the web app."
    >
      <p ref={statusRef} tabIndex={-1} role="status" className={RESET_STATUS_CLASS}>
        Open the link from your email in a browser to choose a new password. It works once and
        expires after a short while.
      </p>
    </AuthPageLayout>
  );
}

const NATIVE_HANDOFF_STEPS = [
  "The sign-in page opens in your browser.",
  "Enter the code this window shows.",
  "Approve the device. This window finishes on its own."
] as const;

function HandoffSteps() {
  return (
    <section
      aria-labelledby="m1-native-handoff-title"
      className="grid gap-3 border-t border-m1-line pt-6"
    >
      <h2
        id="m1-native-handoff-title"
        className="m1-mono text-m1-2xs font-semibold uppercase tracking-[0.12em] text-m1-ink-3"
      >
        What happens next
      </h2>

      <ol className="grid gap-3">
        {NATIVE_HANDOFF_STEPS.map((step, index) => (
          <li key={step} className="grid grid-cols-[1.5rem_1fr] items-baseline gap-3">
            <span
              aria-hidden="true"
              className="m1-mono m1-tabular text-m1-2xs font-semibold leading-5 text-m1-ink-3"
            >
              {String(index + 1).padStart(2, "0")}
            </span>
            <span className="text-m1-sm text-m1-ink-2">{step}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * The native gate. Email and password is the primary path; the RFC 8628 device
 * grant stays one action away so a broken password path is not a dead end.
 */
function NativeAuthCard({
  state,
  userCode,
  verificationUri,
  message,
  onBegin,
  onCancel,
  onSignInWithPassword,
  onSignUpWithPassword,
  onSignInWithGoogle,
  onCancelGoogle,
  onRequestPasswordReset,
  initialStep,
  initialEmail,
  initialTroubleOpen,
  initialReset,
  referralOpen,
  referralCode,
  showReferralEntry,
  onToggleReferral,
  onReferralCodeChange,
  onCommitReferral
}: M1NativeSignInGate & {
  message: string | null;
  initialStep: AuthStep;
  initialEmail: string;
  initialTroubleOpen: boolean;
  initialReset?: "request" | "sent";
  referralOpen: boolean;
  referralCode: string;
  showReferralEntry: boolean;
  onToggleReferral(): void;
  onReferralCodeChange(value: string): void;
  onCommitReferral(): string | null;
}) {
  // Lifted out of the password card so starting the device fallback, or coming
  // back from a failure, does not discard the address the user typed.
  const [email, setEmail] = useState(initialEmail);
  const [messageDismissed, setMessageDismissed] = useState(false);

  useEffect(() => {
    setMessageDismissed(false);
  }, [message]);

  if (state === "beginning" || state === "waiting") {
    return (
      <NativeDeviceCard
        state={state}
        userCode={userCode}
        verificationUri={verificationUri}
        onCancel={onCancel}
      />
    );
  }

  return (
    <NativePasswordCard
      message={messageDismissed ? null : message}
      email={email}
      onEmailChange={setEmail}
      initialStep={initialStep}
      initialTroubleOpen={initialTroubleOpen}
      initialReset={initialReset}
      referralOpen={referralOpen}
      referralCode={referralCode}
      showReferralEntry={showReferralEntry}
      onToggleReferral={onToggleReferral}
      onReferralCodeChange={onReferralCodeChange}
      onCommitReferral={onCommitReferral}
      onBegin={onBegin}
      onSignInWithPassword={onSignInWithPassword}
      onSignUpWithPassword={onSignUpWithPassword}
      onSignInWithGoogle={onSignInWithGoogle}
      onCancelGoogle={onCancelGoogle}
      onRequestPasswordReset={onRequestPasswordReset}
      onDismissMessage={() => setMessageDismissed(true)}
    />
  );
}

function NativePasswordCard({
  message,
  email,
  onEmailChange,
  initialStep,
  initialTroubleOpen,
  initialReset,
  referralOpen,
  referralCode,
  showReferralEntry,
  onToggleReferral,
  onReferralCodeChange,
  onCommitReferral,
  onBegin,
  onSignInWithPassword,
  onSignUpWithPassword,
  onSignInWithGoogle,
  onCancelGoogle,
  onRequestPasswordReset,
  onDismissMessage
}: {
  message: string | null;
  email: string;
  onEmailChange(value: string): void;
  initialStep: AuthStep;
  initialTroubleOpen: boolean;
  initialReset?: "request" | "sent";
  referralOpen: boolean;
  referralCode: string;
  showReferralEntry: boolean;
  onToggleReferral(): void;
  onReferralCodeChange(value: string): void;
  onCommitReferral(): string | null;
  onBegin(): Promise<void>;
  onSignInWithPassword(email: string, password: string): Promise<void>;
  onSignUpWithPassword(email: string, password: string, name: string): Promise<void>;
  onSignInWithGoogle(): Promise<void>;
  onCancelGoogle(): Promise<void>;
  onRequestPasswordReset(email: string): Promise<void>;
  onDismissMessage(): void;
}) {
  const [step, setStep] = useState<AuthStep>(initialStep);
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<AuthErrorField>("form");
  const [errorNonce, setErrorNonce] = useState(0);
  const [showPassword, setShowPassword] = useState(false);
  const [canCreate, setCanCreate] = useState(false);
  const [troubleOpen, setTroubleOpen] = useState(initialTroubleOpen);
  const [resetOpen, setResetOpen] = useState(initialReset !== undefined);
  // The browser handoff has its own pending flag and error row, so a failed
  // Google start never writes to the form's row or moves focus into the form.
  const [googlePending, setGooglePending] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  // The device grant writes to the same OS store as the password path, so a
  // storage failure blocks it too.
  const [storageBlocked, setStorageBlocked] = useState(false);
  const errorRef = useRef<HTMLParagraphElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const googleButtonRef = useRef<HTMLButtonElement | null>(null);
  const googleCancelRef = useRef<HTMLButtonElement | null>(null);
  const googleWasPending = useRef(false);
  const googleMounted = useRef(false);
  const passwordToggled = useRef(false);
  const resetWasOpen = useRef(false);
  const lastStep = useRef<AuthStep>(step);

  // Same rule as the web form: a field error moves focus to the field, a
  // form-level failure to the alert row. A repeated error moves focus again.
  useEffect(() => {
    if (errorNonce === 0) return;
    const target =
      errorField === "email"
        ? emailRef.current
        : errorField === "name"
          ? nameRef.current
          : errorField === "password"
            ? passwordRef.current
            : errorRef.current;
    focusIfPossible(target);
  }, [errorNonce, errorField]);

  useEffect(() => {
    if (passwordToggled.current) focusIfPossible(passwordRef.current);
  }, [showPassword]);

  // A step is a new question, so the control that answers it takes focus.
  useEffect(() => {
    if (lastStep.current === step) return;
    lastStep.current = step;
    focusIfPossible(
      step === "email"
        ? emailRef.current
        : step === "create"
          ? nameRef.current
          : passwordRef.current
    );
  }, [step]);

  // Closing the reset card removes the control that was just pressed. Return
  // focus to the field of the step the card came from.
  useEffect(() => {
    if (resetOpen) {
      resetWasOpen.current = true;
      return;
    }
    if (!resetWasOpen.current) return;
    resetWasOpen.current = false;
    focusIfPossible(
      step === "email"
        ? emailRef.current
        : step === "create"
          ? nameRef.current
          : passwordRef.current
    );
  }, [resetOpen, step]);

  // The Google button is disabled while the browser leg runs, so a browser
  // would blur it to the document. Move focus to the Cancel control that takes
  // its place, and back to the button once the wait ends.
  useEffect(() => {
    if (!googleMounted.current) {
      googleMounted.current = true;
      return;
    }
    if (googlePending) {
      googleWasPending.current = true;
      focusIfPossible(googleCancelRef.current);
      return;
    }
    if (!googleWasPending.current) return;
    googleWasPending.current = false;
    focusIfPossible(googleButtonRef.current);
  }, [googlePending]);

  function fail(next: string, field: AuthErrorField = "form"): void {
    setError(next);
    setErrorField(field);
    setErrorNonce((nonce) => nonce + 1);
  }

  function goToStep(next: AuthStep): void {
    setStep(next);
    setPassword("");
    setName("");
    setShowPassword(false);
    setCanCreate(false);
    setError(null);
    setErrorField("form");
    setErrorNonce(0);
    // A failure from the other step is not about this one.
    setGoogleError(null);
    // A stale device error belongs to the step the user just left.
    onDismissMessage();
  }

  /**
   * Starts the browser leg and keeps the progress state until the shell has the
   * session or the attempt ends. The port owns the fixed copy; no backend text
   * reaches this row.
   */
  async function startGoogle(): Promise<void> {
    if (pending || googlePending) return;
    onCommitReferral();
    setGooglePending(true);
    setGoogleError(null);
    setError(null);
    setErrorField("form");
    setErrorNonce(0);
    try {
      await onSignInWithGoogle();
    } catch (failure) {
      if (
        failure instanceof NativeOAuthFailure &&
        (failure.code === "storage" || failure.code === "storage-unavailable")
      ) {
        setStorageBlocked(true);
      }
      setGoogleError(
        failure instanceof NativeOAuthFailure ? failure.message : safeAuthMessage("unknown")
      );
    } finally {
      setGooglePending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending) return;
    // Only the action in flight owns the alert row: a Google failure from the
    // previous attempt must not sit beside this form's error.
    setGoogleError(null);

    const trimmedEmail = email.trim();

    if (step === "email") {
      if (trimmedEmail === "") {
        fail("Enter your email address.", "email");
        return;
      }
      if (trimmedEmail.length > MAX_EMAIL_LENGTH) {
        fail("Enter an email address of at most 320 characters.", "email");
        return;
      }
      if (!looksLikeEmail(trimmedEmail)) {
        fail("Enter a valid email address.", "email");
        return;
      }
      onEmailChange(trimmedEmail);
      goToStep("password");
      return;
    }

    const trimmedName = name.trim();

    if (password === "") {
      fail(step === "create" ? "Enter a password." : "Enter your password.", "password");
      return;
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      fail("Use a password of at most 1024 characters.", "password");
      return;
    }
    if (step === "create" && trimmedName === "") {
      fail("Enter your name.", "name");
      return;
    }
    if (step === "create" && trimmedName.length > MAX_NAME_LENGTH) {
      fail("Use a name of at most 200 characters.", "name");
      return;
    }
    if (step === "create" && password.length < MIN_PASSWORD_LENGTH) {
      fail("Use a password of at least 12 characters.", "password");
      return;
    }

    onCommitReferral();

    setPending(true);
    setError(null);
    setCanCreate(false);

    try {
      if (step === "create") {
        await onSignUpWithPassword(trimmedEmail, password, trimmedName);
      } else {
        await onSignInWithPassword(trimmedEmail, password);
      }
    } catch (failure) {
      if (
        failure instanceof NativePasswordFailure &&
        (failure.code === "storage" || failure.code === "storage-unavailable")
      ) {
        setStorageBlocked(true);
      }
      // Fixed copy from the port; backend text never reaches this row.
      fail(failure instanceof NativePasswordFailure ? failure.message : safeAuthMessage("unknown"));
      if (step === "password" && isInvalidNativeCredentials(failure)) setCanCreate(true);
    } finally {
      setPassword("");
      setName("");
      setPending(false);
    }
  }

  if (resetOpen) {
    const client: PasswordResetPort = {
      requestPasswordReset: ({ email: target }) => onRequestPasswordReset(target),
      resetPassword: async () => {
        throw new PasswordResetFailure("RESET_PASSWORD_DISABLED");
      }
    };
    return (
      <PasswordResetCard
        initial={initialReset === "sent" ? { step: "sent", email } : { step: "request" }}
        client={client}
        native
        defaultEmail={email}
        onTokenSpent={stripPasswordResetToken}
        onClose={() => setResetOpen(false)}
      />
    );
  }

  const signingUp = step === "create";
  const storeUnavailable = storageBlocked || message === NATIVE_STORAGE_UNAVAILABLE_MESSAGE;
  const describedBy = (field: AuthErrorField): string | undefined =>
    error !== null && errorField === field ? ERROR_ID : undefined;
  // The account being entered is part of the field's name, not a sibling the
  // reader has to remember.
  const describedByWithEmail = (field: AuthErrorField): string | undefined =>
    [describedBy(field), step === "email" ? undefined : EMAIL_CHIP_ID].filter(Boolean).join(" ") ||
    undefined;
  const title =
    step === "create"
      ? "Create your account"
      : step === "password"
        ? "Enter your password"
        : "Sign in";
  const submitLabel = signingUp ? "Create account" : step === "password" ? "Sign in" : "Continue";
  const pendingLabel = signingUp ? "Creating account…" : "Signing in…";

  return (
    <AuthPageLayout
      variant="split"
      testId="m1-auth-state-native"
      title={title}
      footerAlign="center"
    >
      <div className="grid gap-6">
        {message && <ErrorText>{message}</ErrorText>}
        {googleError && <ErrorText>{googleError}</ErrorText>}
        {storeUnavailable && (
          <p id={DEVICE_UNAVAILABLE_ID} role="status" className="text-m1-sm text-m1-ink-3">
            Sign-in needs secure storage on this device.
          </p>
        )}

        {step !== "email" && (
          <div className="grid gap-4">
            <BackButton onClick={() => goToStep("email")} disabled={pending || googlePending} />
            <EmailChip email={email} />
          </div>
        )}

        <form
          data-testid="m1-auth-form"
          onSubmit={(event) => void submit(event)}
          noValidate
          className="grid gap-4"
        >
          {step === "email" && (
            <M1Field
              ref={emailRef}
              id="m1-auth-email"
              label="Email"
              variant="rule"
              type="email"
              name="email"
              autoComplete="username"
              placeholder="you@example.com"
              value={email}
              onChange={(event) => onEmailChange(event.target.value)}
              disabled={pending}
              required
              aria-invalid={error !== null && errorField === "email" ? true : undefined}
              aria-describedby={describedBy("email")}
            />
          )}

          {signingUp && (
            <M1Field
              ref={nameRef}
              id="m1-auth-name"
              label="Name"
              variant="rule"
              type="text"
              name="name"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={pending}
              required
              aria-invalid={error !== null && errorField === "name" ? true : undefined}
              aria-describedby={describedByWithEmail("name")}
            />
          )}

          {step !== "email" && (
            <M1Field
              ref={passwordRef}
              id="m1-auth-password"
              label="Password"
              variant="rule"
              labelTrailing={
                signingUp ? undefined : (
                  <TextButton
                    size="sm"
                    ariaLabel="Forgot password?"
                    onClick={() => {
                      // The abandoned credential must not reappear after the
                      // reset card closes, and its alert row must not outlive
                      // the swap.
                      setPassword("");
                      setName("");
                      setShowPassword(false);
                      setGoogleError(null);
                      setResetOpen(true);
                    }}
                    disabled={pending}
                  >
                    Forgot password?
                  </TextButton>
                )
              }
              type={showPassword ? "text" : "password"}
              name="password"
              autoComplete={signingUp ? "new-password" : "current-password"}
              minLength={signingUp ? MIN_PASSWORD_LENGTH : undefined}
              hint={signingUp ? PASSWORD_HINT : undefined}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={pending}
              required
              aria-invalid={error !== null && errorField === "password" ? true : undefined}
              aria-describedby={describedByWithEmail("password")}
              trailing={
                <M1IconButton
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  aria-pressed={showPassword}
                  aria-controls="m1-auth-password"
                  onClick={() => {
                    passwordToggled.current = true;
                    setShowPassword((value) => !value);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  disabled={pending}
                >
                  {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                  {/* Text content names the control where `aria-label` is dropped. */}
                  <span className="m1-sr-only">
                    {showPassword ? "Hide password" : "Show password"}
                  </span>
                </M1IconButton>
              }
            />
          )}

          {showReferralEntry && (
            <div className="grid gap-2">
              <div className="flex justify-center">
                <TextButton
                  size="sm"
                  ariaLabel="Have a referral code?"
                  ariaExpanded={referralOpen}
                  ariaControls={referralOpen ? "m1-auth-referral-code" : undefined}
                  onClick={onToggleReferral}
                  disabled={pending}
                >
                  Have a referral code?
                </TextButton>
              </div>
              {referralOpen && (
                <M1Field
                  id="m1-auth-referral-code"
                  label="Referral code"
                  variant="rule"
                  type="text"
                  name="referral_code"
                  autoComplete="off"
                  spellCheck={false}
                  hint="You can add it after signing in too."
                  value={referralCode}
                  onChange={(event) => onReferralCodeChange(event.target.value)}
                  disabled={pending}
                />
              )}
            </div>
          )}

          {error && formError(ERROR_ID, error, errorRef, errorField === "form")}

          <M1Button
            type="submit"
            size="lg"
            disabled={pending || googlePending}
            className="h-[3.375rem] w-full text-m1-body sm:h-[3.375rem]"
            aria-label={submitLabel}
          >
            {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
            {pending ? pendingLabel : submitLabel}
          </M1Button>

          {canCreate && step === "password" && (
            <div className="flex justify-center">
              <TextButton
                ariaLabel="Create an account instead"
                onClick={() => goToStep("create")}
                disabled={pending}
              >
                Create an account instead
              </TextButton>
            </div>
          )}
        </form>

        {step === "email" && (
          <div className="grid gap-4">
            {googlePending ? (
              <GoogleWaitCard ref={googleCancelRef} onCancel={() => void onCancelGoogle()} />
            ) : (
              <>
                <OrDivider />
                <M1Button
                  ref={googleButtonRef}
                  type="button"
                  variant="secondary"
                  size="lg"
                  className="h-[3.375rem] w-full justify-center gap-2.5 text-m1-body sm:h-[3.375rem]"
                  onClick={() => void startGoogle()}
                  disabled={pending || storeUnavailable}
                  aria-describedby={storeUnavailable ? DEVICE_UNAVAILABLE_ID : undefined}
                >
                  <GoogleMark />
                  Continue with Google
                </M1Button>
              </>
            )}

            <TroubleSigningIn open={troubleOpen} onToggle={() => setTroubleOpen((value) => !value)}>
              <M1Button
                type="button"
                variant="secondary"
                size="lg"
                className="w-full h-11 justify-center sm:h-11"
                onClick={() => {
                  onCommitReferral();
                  void onBegin();
                }}
                disabled={pending || storeUnavailable}
                aria-describedby={storeUnavailable ? DEVICE_UNAVAILABLE_ID : undefined}
                aria-label="Use a device code"
              >
                Use a device code
              </M1Button>
            </TroubleSigningIn>
          </div>
        )}
      </div>
    </AuthPageLayout>
  );
}

function NativeDeviceCard({
  state,
  userCode,
  verificationUri,
  onCancel
}: {
  state: M1NativeSignInState;
  userCode: string | null;
  verificationUri: string | null;
  onCancel(): Promise<void>;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const waiting = state === "waiting";

  async function copyCode(): Promise<void> {
    if (userCode === null) return;
    try {
      await navigator.clipboard.writeText(userCode);
      setCopyState("copied");
    } catch {
      setCopyState("error");
    }
  }

  return (
    <AuthPageLayout
      variant="split"
      testId="m1-auth-state-native"
      title={waiting ? "Approve this device" : "Opening your browser"}
      description={
        waiting ? "Enter this code on the sign-in page." : "The sign-in page opens in your browser."
      }
    >
      {!waiting && (
        <div className="grid gap-4">
          <div className="grid gap-2">
            <p role="status" aria-live="polite" className="text-m1-sm leading-5 text-m1-ink-2">
              Waiting for the sign-in page
            </p>
            <ProgressLine />
          </div>

          <HandoffSteps />

          <M1Button
            type="button"
            variant="ghost"
            size="lg"
            className="w-full"
            onClick={() => void onCancel()}
            aria-label="Cancel device sign-in"
          >
            Cancel
          </M1Button>
        </div>
      )}

      {waiting && (
        <div className="grid gap-4">
          <div className="grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-m1-2xs font-medium leading-4 text-m1-ink-3">Your code</p>
              <M1IconButton
                onClick={() => void copyCode()}
                disabled={userCode === null}
                aria-label="Copy device code"
                className="-mr-1"
              >
                <Copy aria-hidden="true" />
              </M1IconButton>
            </div>

            <code
              data-testid="m1-native-user-code"
              className="m1-mono m1-tabular block min-w-0 select-all break-all text-m1-code font-semibold leading-[1.875rem] tracking-[0.18em] text-m1-ink"
            >
              {userCode ?? "…"}
            </code>

            {copyState !== "idle" && (
              <p role="status" className="text-m1-2xs leading-4 text-m1-ink-3">
                {copyState === "copied" ? "Copied" : "Couldn't copy"}
              </p>
            )}
          </div>

          <div className="grid gap-2 border-t border-m1-line pt-4">
            <p role="status" aria-live="polite" className="text-m1-sm leading-5 text-m1-ink-2">
              Waiting for approval
            </p>
            <SweepLine />
          </div>

          <div className="grid gap-4">
            {verificationUri !== null && (
              <M1Button asChild size="lg" className="w-full">
                <a
                  href={verificationUri}
                  onClick={(event) => {
                    event.preventDefault();
                    openVerificationUri(verificationUri);
                  }}
                  aria-label="Open the sign-in page"
                >
                  Open browser
                </a>
              </M1Button>
            )}

            <M1Button
              type="button"
              variant="ghost"
              size="lg"
              className="w-full"
              onClick={() => void onCancel()}
              aria-label="Cancel device sign-in"
            >
              Cancel
            </M1Button>
          </div>
        </div>
      )}
    </AuthPageLayout>
  );
}

function VerifyEmailCard({
  email,
  onResend,
  onBack,
  description
}: {
  email: string | null;
  onResend(): Promise<void>;
  onBack(): void;
  description?: string;
}) {
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function resend(): Promise<void> {
    if (sending) return;
    setSending(true);
    setNotice(null);
    setError(null);
    try {
      await onResend();
      setNotice("If that address still needs verification, we sent a new email.");
    } catch (failure) {
      setError(safeAuthMessage(failure instanceof AuthFailure ? failure.code : "unknown"));
    } finally {
      setSending(false);
    }
  }

  return (
    <AuthPageLayout
      variant="split"
      testId="m1-auth-state-verify-email"
      title="Check your inbox"
      description={
        description ??
        (email === null
          ? "We sent you an email. Open the link inside to continue."
          : `We sent an email to ${email}. Open the link inside to continue, and check spam if it hasn't arrived in a minute.`)
      }
    >
      {notice && <Message>{notice}</Message>}
      {error && <ErrorText>{error}</ErrorText>}

      <M1Button
        type="button"
        size="lg"
        className="w-full h-11 border-b border-m1-signal-hover text-m1-body sm:h-11"
        onClick={() => void resend()}
        disabled={sending}
        aria-label="Resend verification email"
      >
        {sending && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        {sending ? "Sending…" : "Resend email"}
      </M1Button>
      <div className="flex justify-center">
        <TextButton ariaLabel="Back to sign in" onClick={onBack} disabled={sending}>
          Back to sign in
        </TextButton>
      </div>
    </AuthPageLayout>
  );
}
