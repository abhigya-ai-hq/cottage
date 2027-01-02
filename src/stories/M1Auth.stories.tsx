import type { Meta, StoryObj } from "@storybook/react";
import { M1AuthGate, type M1AuthGateProps } from "@/m1/M1AuthGate";
import { SOCIAL_FAILED_MESSAGE } from "@/adapters/better-auth/social";
import { DeviceApproval } from "@/m1/DeviceApproval";
import type { DeviceApprovalPort } from "@/adapters/better-auth/deviceApproval";
import { Onboarding, RecoveryKeyReveal } from "@/m1/M1App";
import { UnconfiguredShell } from "@/components/UnconfiguredShell";
import type { AuthPort } from "@/ports/auth";

function encodeSegment(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function storyToken(): string {
  const payload = encodeSegment({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: "story-user",
    scope: "chat"
  });
  return `${payload}.${encodeSegment("storybook-signature")}`;
}

const storyAuth: AuthPort = {
  getSession: async () => ({
    userId: "story-user",
    entitled: true,
    email: "you@example.com"
  }),
  mintToken: async () => storyToken(),
  signIn: async () => {},
  signUp: async () => ({ sessionCreated: true }),
  sendVerificationEmail: async () => {},
  signOut: async () => {}
};

const storyDevice: DeviceApprovalPort = {
  check: async () => ({ kind: "pending", clientName: "Cottage" }),
  approve: async () => ({ kind: "approved" }),
  deny: async () => ({ kind: "denied" })
};

const authGateProps: M1AuthGateProps = {
  status: "signed-out",
  message: null,
  pendingEmail: null,
  onSignIn: async () => {},
  onSignUp: async () => {},
  onResend: async () => {},
  onSignOut: () => {},
  onRetry: () => {}
};

const recoveryKey = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPEQ";

/** The shell's two sign-in mechanisms; the device grant is the fallback. */
const storyNativeGate = {
  onBegin: async () => {},
  onCancel: async () => {},
  onSignInWithPassword: async () => {},
  onSignUpWithPassword: async () => {},
  onSignInWithGoogle: async () => {},
  onCancelGoogle: async () => {},
  onRequestPasswordReset: async () => {}
};

const meta = {
  title: "M1/Auth",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignedOut: Story = {
  render: () => <M1AuthGate {...authGateProps} />
};

export const SignedOutWithMessage: Story = {
  name: "Signed out (session message)",
  render: () => {
    const props: M1AuthGateProps = { ...authGateProps, message: "Email verified. Sign in." };
    return <M1AuthGate {...props} />;
  }
};

export const PasswordStep: Story = {
  name: "Enter your password",
  render: () => (
    <M1AuthGate {...authGateProps} initialStep="password" initialEmail="you@example.com" />
  )
};

export const SignUp: Story = {
  name: "Create account",
  render: () => (
    <M1AuthGate {...authGateProps} initialStep="create" initialEmail="you@example.com" />
  )
};

export const GooglePending: Story = {
  name: "Finish in your browser",
  render: () => <M1AuthGate {...authGateProps} initialGooglePending />
};

export const GoogleError: Story = {
  name: "Google failed",
  render: () => <M1AuthGate {...authGateProps} initialGoogleError={SOCIAL_FAILED_MESSAGE} />
};

export const VerifyEmail: Story = {
  name: "Check your inbox",
  render: () => (
    <M1AuthGate {...authGateProps} status="verify-email" pendingEmail="you@example.com" />
  )
};

export const NativeVerifyEmail: Story = {
  name: "Native check your inbox",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      status="verify-email"
      pendingEmail="you@example.com"
      nativeSignIn={{ state: "idle", userCode: null, verificationUri: null, ...storyNativeGate }}
    />
  )
};

export const AuthLoading: Story = {
  name: "Restoring session",
  render: () => <M1AuthGate {...authGateProps} status="loading" />
};

export const DarkSignedOut: Story = {
  name: "Signed out (dark)",
  render: () => (
    <div className="contents dark">
      <M1AuthGate {...authGateProps} />
    </div>
  )
};

export const DarkPasswordStep: Story = {
  name: "Enter your password (dark)",
  render: () => (
    <div className="contents dark">
      <M1AuthGate {...authGateProps} initialStep="password" initialEmail="you@example.com" />
    </div>
  )
};

export const DarkSignUp: Story = {
  name: "Create account (dark)",
  render: () => (
    <div className="contents dark">
      <M1AuthGate {...authGateProps} initialStep="create" initialEmail="you@example.com" />
    </div>
  )
};

export const DarkGooglePending: Story = {
  name: "Finish in your browser (dark)",
  render: () => (
    <div className="contents dark">
      <M1AuthGate {...authGateProps} initialGooglePending />
    </div>
  )
};

export const AuthUnentitled: Story = {
  name: "Unentitled account",
  render: () => <M1AuthGate {...authGateProps} status="unentitled" />
};

export const AuthUnavailable: Story = {
  name: "Auth unavailable",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      status="unavailable"
      message="Could not reach the sign-in service. Check your connection and try again."
    />
  )
};

export const NativeIdle: Story = {
  name: "Native sign-in (idle)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      nativeSignIn={{
        state: "idle",
        userCode: null,
        verificationUri: null,
        ...storyNativeGate
      }}
    />
  )
};

export const NativeTrouble: Story = {
  name: "Native sign-in (trouble open)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      initialTroubleOpen
      nativeSignIn={{
        state: "idle",
        userCode: null,
        verificationUri: null,
        ...storyNativeGate
      }}
    />
  )
};

export const NativeSignUp: Story = {
  name: "Native sign-in (create account)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      initialStep="create"
      initialEmail="you@example.com"
      nativeSignIn={{
        state: "idle",
        userCode: null,
        verificationUri: null,
        ...storyNativeGate
      }}
    />
  )
};

export const NativeDark: Story = {
  name: "Native sign-in (dark)",
  render: () => (
    <div className="contents dark">
      <M1AuthGate
        {...authGateProps}
        nativeSignIn={{
          state: "idle",
          userCode: null,
          verificationUri: null,
          ...storyNativeGate
        }}
      />
    </div>
  )
};

export const NativeForgotPassword: Story = {
  name: "Native sign-in (forgot password)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      initialNativeReset="request"
      nativeSignIn={{
        state: "idle",
        userCode: null,
        verificationUri: null,
        ...storyNativeGate
      }}
    />
  )
};

export const NativeForgotPasswordSent: Story = {
  name: "Native sign-in (reset sent)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      initialNativeReset="sent"
      nativeSignIn={{
        state: "idle",
        userCode: null,
        verificationUri: null,
        ...storyNativeGate
      }}
    />
  )
};

export const NativeBeginning: Story = {
  name: "Native sign-in (beginning)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      nativeSignIn={{
        state: "beginning",
        userCode: null,
        verificationUri: null,
        ...storyNativeGate
      }}
    />
  )
};

export const NativeWaiting: Story = {
  name: "Native sign-in (waiting for browser)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      nativeSignIn={{
        state: "waiting",
        userCode: "ABCD-EFGH",
        verificationUri: "https://app.cottage.abhigya.ai/device",
        ...storyNativeGate
      }}
    />
  )
};

export const NativeError: Story = {
  name: "Native sign-in (error)",
  render: () => (
    <M1AuthGate
      {...authGateProps}
      message="Device sign-in was denied in the browser."
      nativeSignIn={{
        state: "error",
        userCode: null,
        verificationUri: null,
        ...storyNativeGate
      }}
    />
  )
};

export const DeviceApprovalForm: Story = {
  name: "Approve sign-in",
  render: () => <DeviceApproval auth={storyAuth} device={storyDevice} />
};

export const Welcome: Story = {
  render: () => (
    <Onboarding onCreated={() => {}} onRestored={() => {}} onLink={() => {}} busy={false} />
  )
};

export const WelcomeRecoveryOpen: Story = {
  name: "Welcome (recovery key open)",
  render: () => (
    <Onboarding
      onCreated={() => {}}
      onRestored={() => {}}
      onLink={() => {}}
      recoveryOpen
      busy={false}
    />
  )
};

export const DarkWelcome: Story = {
  name: "Welcome (dark)",
  render: () => (
    <div className="contents dark">
      <Onboarding onCreated={() => {}} onRestored={() => {}} onLink={() => {}} busy={false} />
    </div>
  )
};

export const CreateAccount: Story = {
  name: "Create account (loading)",
  render: () => (
    <Onboarding
      mode="create"
      onCreated={() => {}}
      onRestored={() => {}}
      onLink={() => {}}
      busy={false}
    />
  )
};

export const CreateAccountError: Story = {
  name: "Create account (error)",
  render: () => (
    <Onboarding
      mode="create"
      onCreated={() => {}}
      onRestored={() => {}}
      onLink={() => {}}
      busy={false}
      error="Couldn't create your account. Try again."
    />
  )
};

export const DarkCreateAccount: Story = {
  name: "Create account (loading, dark)",
  render: () => (
    <div className="contents dark">
      <Onboarding
        mode="create"
        onCreated={() => {}}
        onRestored={() => {}}
        onLink={() => {}}
        busy={false}
      />
    </div>
  )
};

export const DarkCreateAccountError: Story = {
  name: "Create account (error, dark)",
  render: () => (
    <div className="contents dark">
      <Onboarding
        mode="create"
        onCreated={() => {}}
        onRestored={() => {}}
        onLink={() => {}}
        busy={false}
        error="Couldn't create your account. Try again."
      />
    </div>
  )
};

export const RecoveryKey: Story = {
  render: () => (
    <RecoveryKeyReveal
      recoveryKey={recoveryKey}
      envelopeSaved
      envelopeError={null}
      envelopeWarning={null}
      onRetryEnvelope={() => {}}
      onConfirm={() => {}}
      busy={false}
    />
  )
};

export const RecoveryKeyEnvelopeError: Story = {
  name: "Recovery key (envelope error)",
  render: () => (
    <RecoveryKeyReveal
      recoveryKey={recoveryKey}
      envelopeSaved={false}
      envelopeError="The envelope service is unavailable. The recovery key is unchanged; try again when it is reachable."
      envelopeWarning={null}
      onRetryEnvelope={() => {}}
      onConfirm={() => {}}
      busy={false}
    />
  )
};

/**
 * The two outcomes the save can reach. They are opening states rather than a
 * click, because a story cannot press the button; the card renders them from
 * the same state the click produces.
 */
export const RecoveryKeySaved: Story = {
  name: "Recovery key (saved)",
  render: () => (
    <RecoveryKeyReveal
      recoveryKey={recoveryKey}
      envelopeSaved
      envelopeError={null}
      envelopeWarning={null}
      onRetryEnvelope={() => {}}
      onConfirm={() => {}}
      busy={false}
      initialSave={{ kind: "saved" }}
    />
  )
};

export const RecoveryKeyRefused: Story = {
  name: "Recovery key (couldn't save)",
  render: () => (
    <RecoveryKeyReveal
      recoveryKey={recoveryKey}
      envelopeSaved
      envelopeError={null}
      envelopeWarning={null}
      onRetryEnvelope={() => {}}
      onConfirm={() => {}}
      busy={false}
      initialSave={{ kind: "failed", reason: "The file couldn't be written." }}
    />
  )
};

export const DarkRecoveryKey: Story = {
  name: "Recovery key (dark)",
  render: () => (
    <div className="contents dark">
      <RecoveryKeyReveal
        recoveryKey={recoveryKey}
        envelopeSaved
        envelopeError={null}
        envelopeWarning={null}
        onRetryEnvelope={() => {}}
        onConfirm={() => {}}
        busy={false}
      />
    </div>
  )
};

export const Unconfigured: Story = {
  name: "Unconfigured build",
  render: () => <UnconfiguredShell />
};
