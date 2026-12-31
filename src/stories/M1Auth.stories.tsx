import type { Meta, StoryObj } from "@storybook/react";
import { M1AuthGate, type M1AuthGateProps } from "@/m1/M1AuthGate";
import { SOCIAL_FAILED_MESSAGE } from "@/adapters/better-auth/social";
import { DeviceApproval } from "@/m1/DeviceApproval";
import { Sessions, type DeviceTablePort } from "@/m1/Sessions";
import type { DeviceRegistryPort } from "@/m1/deviceRegistry";
import type { DeviceEnforcementPort } from "@/m1/deviceEnforcement";
import type { SessionsPort } from "@/adapters/better-auth/sessions";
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

const storySessions: SessionsPort = {
  list: async () => ({
    kind: "ok",
    sessions: [
      {
        id: "story-current",
        createdAt: "2026-11-29T09:12:00.000Z",
        updatedAt: "2026-11-29T09:12:00.000Z",
        expiresAt: "2026-12-29T09:12:00.000Z",
        ipAddress: "203.0.113.24",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        current: true
      },
      {
        id: "story-phone",
        createdAt: "2026-11-27T18:04:00.000Z",
        updatedAt: "2026-11-28T08:30:00.000Z",
        expiresAt: "2026-12-27T18:04:00.000Z",
        ipAddress: null,
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1",
        current: false
      },
      {
        id: "story-office",
        createdAt: "2026-11-20T13:41:00.000Z",
        updatedAt: "2026-11-24T16:08:00.000Z",
        expiresAt: "2026-12-20T13:41:00.000Z",
        ipAddress: "198.51.100.7",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
        current: false
      }
    ]
  }),
  revoke: async () => ({ kind: "revoked" })
};

const storyOwnerId = "AQEBAQEBAQEBAQEBAQEBAQ";

/** The server registry is the authority for these rows. */
const storyDevices: DeviceRegistryPort = {
  list: async () => ({
    kind: "ok",
    devices: [
      {
        deviceId: "hT7kR2mQ9xL4pN8vB3cF6wZ1sJ5dG0yA2eU7iO4rK9",
        ownerId: storyOwnerId,
        createdAt: "2026-11-02T09:14:00.000Z",
        revokedAt: null
      },
      {
        deviceId: "pK4nV8tY2rW6sD1xF9zC3bH7jM5qL0gA2eU4iO1sT6",
        ownerId: storyOwnerId,
        createdAt: "2026-10-28T12:00:00.000Z",
        revokedAt: null
      },
      {
        deviceId: "mR3vQ2sT7bY1nK8pL5wX0cZ4aH6jF9dG2eS1uV8k",
        ownerId: storyOwnerId,
        createdAt: "2026-10-20T08:00:00.000Z",
        revokedAt: "2026-11-28T18:24:00.000Z"
      }
    ]
  })
};

/** Local cache: labels only, never existence or an activity signal. */
const storyDeviceCache: DeviceTablePort = {
  list: async () => ({
    kind: "ok",
    localDeviceId: "hT7kR2mQ9xL4pN8vB3cF6wZ1sJ5dG0yA2eU7iO4rK9",
    entries: [
      {
        deviceId: "hT7kR2mQ9xL4pN8vB3cF6wZ1sJ5dG0yA2eU7iO4rK9",
        state: "active",
        signedAt: "2026-11-02T09:14:00.000Z",
        revokedAt: null,
        label: "Chrome on macOS",
        // The device the user is holding: shows the "This device" mark.
        local: true
      },
      {
        deviceId: "pK4nV8tY2rW6sD1xF9zC3bH7jM5qL0gA2eU4iO1sT6",
        state: "active",
        signedAt: "2026-10-28T12:00:00.000Z",
        revokedAt: null,
        local: false
      },
      {
        deviceId: "mR3vQ2sT7bY1nK8pL5wX0cZ4aH6jF9dG2eS1uV8k",
        state: "revoked",
        signedAt: "2026-10-20T08:00:00.000Z",
        revokedAt: "2026-11-28T18:24:00.000Z",
        label: "Safari on iPhone",
        local: false
      }
    ]
  })
};

const noDevices: DeviceRegistryPort = { list: async () => ({ kind: "ok", devices: [] }) };

/** A registry that never answers: the loading state stays honest. */
const loadingDevices: DeviceRegistryPort = { list: () => new Promise(() => {}) };

/** A reachable session list with an unreachable device registry. */
const failingDevices: DeviceRegistryPort = { list: async () => ({ kind: "network" }) };

/** A row the registry knows but this browser has never synced. */
const serverOnlyDevices: DeviceRegistryPort = {
  list: async () => ({
    kind: "ok",
    devices: [
      {
        deviceId: "nS8wT1cV5bN2mK7pL4xZ9aH3jF6dG0eU7iO2rY5tQ1",
        ownerId: storyOwnerId,
        createdAt: "2026-11-30T09:00:00.000Z",
        revokedAt: null
      }
    ]
  })
};

/** The cache still says active for a device the registry reports removed. */
const staleCache: DeviceTablePort = {
  list: async () => ({
    kind: "ok",
    localDeviceId: null,
    entries: [
      {
        deviceId: "mR3vQ2sT7bY1nK8pL5wX0cZ4aH6jF9dG2eS1uV8k",
        state: "active",
        signedAt: "2026-10-20T08:00:00.000Z",
        revokedAt: null,
        label: "Safari on iPhone",
        local: false
      }
    ]
  })
};

const enforcedRemoval: DeviceEnforcementPort = {
  read: async () => ({ enforced: true, revoked: false })
};

const noDeviceCache: DeviceTablePort = {
  list: async () => ({ kind: "ok", entries: [], localDeviceId: null })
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

export const DevicesAndSessions: Story = {
  name: "Devices",
  render: () => (
    <Sessions
      auth={storyAuth}
      sessions={storySessions}
      devices={storyDevices}
      deviceCache={storyDeviceCache}
    />
  )
};

export const DarkDevices: Story = {
  name: "Devices (dark)",
  render: () => (
    <div className="contents dark">
      <Sessions
        auth={storyAuth}
        sessions={storySessions}
        devices={storyDevices}
        deviceCache={storyDeviceCache}
      />
    </div>
  )
};

export const DevicesLoading: Story = {
  name: "Devices (loading)",
  render: () => (
    <Sessions
      auth={storyAuth}
      devices={loadingDevices}
      deviceCache={noDeviceCache}
      sessions={{
        list: () => new Promise(() => {}),
        revoke: async () => ({ kind: "unknown" })
      }}
    />
  )
};

export const DevicesEmpty: Story = {
  name: "Devices (empty)",
  render: () => (
    <Sessions
      auth={storyAuth}
      devices={noDevices}
      deviceCache={noDeviceCache}
      sessions={{
        list: async () => ({ kind: "ok", sessions: [] }),
        revoke: async () => ({ kind: "unknown" })
      }}
    />
  )
};

export const SessionsError: Story = {
  name: "Sessions (error)",
  render: () => (
    <Sessions
      auth={storyAuth}
      devices={noDevices}
      deviceCache={noDeviceCache}
      sessions={{
        list: async () => ({ kind: "network" }),
        revoke: async () => ({ kind: "unknown" })
      }}
    />
  )
};

export const DevicesServerError: Story = {
  name: "Devices (device list unreachable)",
  render: () => (
    <Sessions
      auth={storyAuth}
      devices={failingDevices}
      deviceCache={noDeviceCache}
      sessions={storySessions}
    />
  )
};

export const DevicesServerOnly: Story = {
  name: "Devices (server-only row)",
  render: () => (
    <Sessions
      auth={storyAuth}
      devices={serverOnlyDevices}
      deviceCache={noDeviceCache}
      sessions={storySessions}
    />
  )
};

export const DevicesStaleCache: Story = {
  name: "Devices (stale cache claims active)",
  render: () => (
    <Sessions
      auth={storyAuth}
      devices={storyDevices}
      deviceCache={staleCache}
      sessions={storySessions}
    />
  )
};

export const DevicesEnforced: Story = {
  name: "Devices (enforced removal)",
  render: () => (
    <Sessions
      auth={storyAuth}
      sessions={storySessions}
      devices={storyDevices}
      deviceCache={storyDeviceCache}
      enforcement={enforcedRemoval}
    />
  )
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

export const RecoveryKey: Story = {
  render: () => (
    <RecoveryKeyReveal
      recoveryKey={recoveryKey}
      envelopeSaved
      envelopeError={null}
      envelopeWarning={null}
      onRetryEnvelope={() => {}}
      onConfirm={() => {}}
      onStartOver={() => {}}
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
      onStartOver={() => {}}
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
      onStartOver={() => {}}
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
      onStartOver={() => {}}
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
        onStartOver={() => {}}
        busy={false}
      />
    </div>
  )
};

export const Unconfigured: Story = {
  name: "Unconfigured build",
  render: () => <UnconfiguredShell />
};
