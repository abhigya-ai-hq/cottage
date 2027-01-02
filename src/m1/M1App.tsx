/**
 * M1 sync composition root.
 *
 * `M1Chat` owns authentication. This component listens to its auth user id and,
 * only for that signed-in account, runs the owner gate, relay admission, Evolu
 * runtime, and synced history. Nothing is loaded for a signed-out user, and a
 * sign-out disposes the previous account's runtime immediately.
 *
 * The owner gate now works on the Account Secret model: enrollment creates a
 * random Account Secret and recovery key, seals the secret in an opaque
 * envelope, stores the envelope on the relay, and shows the recovery key once.
 * Restore fetches the envelope by the recovery-key-derived locator, opens it,
 * and derives the same owner. The recovery key is never stored.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from "react";
import { AlertTriangle, ChevronDown, Copy, Download, RefreshCw } from "lucide-react";
import type { AppOwner } from "@evolu/common";
import { M1Button } from "./ui/M1Button";
import { M1Wordmark } from "./ui/M1Wordmark";
import { useBackDismiss } from "./backLayers";
import { installNativeBack } from "@/platform/nativeBack";
import { APP_ORIGIN } from "@/config/domains";
import { betterAuthClient } from "@/adapters/better-auth/http";
import { cn } from "@/utils/utils";
import type { AuthPort, TokenProvider } from "@/ports/auth";
import {
  DeviceCertError,
  type DeviceCertPort,
  type DeviceStatusPort,
  type DeviceStatusResponse
} from "@/ports/deviceCert";
import type { FilePort } from "@/ports/file";
import type { BillingPort } from "@/ports/billing";
import type { FeedbackPort } from "@/ports/feedback";
import { resolveFeedbackPort } from "./feedback/resolveFeedbackPort";
import {
  contractRealm,
  createPlatform,
  type Platform,
  type PlatformRealm
} from "@/platform/platform";
import type { NativeDeviceSignIn } from "@/adapters/native/m1DeviceSignIn";
import type { NativePasswordSignIn } from "@/adapters/native/m1PasswordSignIn";
import type { NativeOAuthSignIn } from "@/adapters/native/m1OAuthSignIn";
import { createNativeWorkspacePort } from "@/adapters/native/workspace";
import { createNativeWorkspaceOpen } from "@/adapters/native/workspaceOpen";
import type { FolderPickerPort } from "@/ports/folderPicker";
import type { WorkspacePort } from "@/ports/workspace";
import type { WorkspaceOpenPort } from "@/ports/workspaceOpen";
import type { DigestStorage } from "./attestation";
import type { AppFocusSource } from "@/adapters/native/m1AppFocus";
import { tauriAppFocusSource } from "@/adapters/native/m1AppFocus";
import { M1Chat, type M1ChatAgent, type M1ChatHistory } from "./M1Chat";
import {
  configuredPushUrl,
  createDefaultTauriPushBridge,
  createLocalPushStore,
  createPushRegistrationService,
  createUnsupportedPushBridge,
  PushShellController,
  requestConversationOpener,
  resolvePushTokenUrl,
  type PushFetch,
  type PushNativeBridge,
  type PushNotificationTarget,
  type PushRegistrationService,
  type PushRegistrationStore
} from "./push";
import { getToken } from "./token";
import { createAgentCommands } from "./agentCommands";
import { createAgentRemoteCommands } from "./agentRemote";
import { agentRealmFor, deviceToolsForAgent, supportsRemoteHosts } from "./agentSurface";
import { defaultInvoke, type Invoke } from "@/platform/invoke";
import { M1ExportSourceContext, type ExportFile, type M1ExportSource } from "./export";
import { clearConversationStore } from "./conversationStore";
import {
  M1_ENVELOPE_CONFIG_ERROR,
  M1_ENVELOPE_URLS,
  M1_PROXY_URL,
  M1_RELAY_CONFIG_ERROR,
  M1_RELAY_TARGETS,
  m1DevRegisterToken,
  m1RelaysReady,
  type RelayTarget
} from "./config";
import {
  ENVELOPE_BYTES,
  ENVELOPE_VERSION,
  RECOVERY_KEY_BYTES,
  decodeRecoveryKey,
  deriveLocator,
  deriveTinfoilCacheSecret,
  encodeRecoveryKey,
  formatRecoveryKey,
  generateAccountSecret,
  generateRecoveryKey,
  openEnvelope,
  sealEnvelope,
  toBase64Url
} from "./accountSecret";
import {
  createIndexedDbAccountSecretKeyValueStore,
  createAccountSecretStore,
  newAccountSecretRecord,
  newLinkedAccountSecretRecord,
  AccountSecretStoreError,
  type AccountSecretKeyValueStore,
  type AccountSecretRecord,
  type AccountSecretStore
} from "./accountSecretStore";
import { createM1Owner, shortOwnerId } from "./owner";
import {
  checkRelayAdmission,
  checkRelayAdmissions,
  type AdmissionBlockedReason,
  type AdmissionResult,
  type AdmissionRetryableReason
} from "./relay";
import { createDevPassSource, createHttpPassSource, type PassSource } from "./passSource";
import {
  clearReplaceIntent,
  readReplaceIntent,
  replaceIntentApplies,
  writeReplaceIntent,
  type ReplaceIntent
} from "./replaceIntent";
import type { connectM1, streamM1Chat } from "./inference";
import {
  createEnvelopeClient,
  openHighestEnvelope,
  EnvelopeClientError,
  type EnvelopeClient,
  type EnvelopePutResult
} from "./envelopeClient";
import {
  acquireM1EvoluRuntime,
  deleteM1EvoluDatabase,
  disposeM1EvoluRuntime,
  disposeM1WorkspaceForUser,
  forgetM1WorkspaceOwner,
  rememberM1WorkspaceOwner,
  type M1EvoluRuntime
} from "./evoluRuntime";
import { useEvoluHistory, useEvoluMemory, useOwnerSyncStatus } from "./useEvolu";
import { m1ConnectivityStatusLine, useM1Connectivity, type M1AdmissionLink } from "./connectivity";
import {
  defaultOfflineSessionStore,
  offlineSessionFor,
  type OfflineSessionStore
} from "./offlineSession";
import { useAgentHistory } from "./useAgentHistory";
import { useDeviceCredentials } from "./useDeviceCredentials";
import { useDeviceNativeIdentity } from "./useDeviceNativeIdentity";
import { getPlatformType } from "@/utils/platform";
import { useDeviceCert } from "./useDeviceCert";
import { useRelayCertRecovery } from "./useRelayCertRecovery";
import type { DeviceCertificateNoticeConfig } from "./DeviceCertificateNotice";
import { deviceCertificateNoticeCopy } from "./deviceCertificateCopy";
import { clearDeviceCert } from "./deviceCert";
import { createWebDeviceCertClient } from "@/adapters/web/deviceCert";
import { createWebDevicesClient } from "@/adapters/web/devices";
import { createWebBillingClient } from "@/adapters/web/billing";
import { createNativeBillingClient } from "@/adapters/native/billing";
import { createDesktopBillingClient } from "@/adapters/native/desktopBilling";
import type { DevicesPort } from "@/ports/devices";
import { buildDeviceStatusRequest, DEVICE_CERT_KEY_PREFIX } from "./deviceCert";
import {
  base64UrlDecode,
  deviceKeyStorageKey,
  loadOrCreateDeviceKey,
  loadStoredDeviceKey,
  revokeDeviceRow
} from "./device";
import { identityFrom, base64UrlEncode } from "./relayAuth";
import { currentDeviceLabel } from "./deviceLabel";
import { WorkspaceGate } from "./WorkspaceGate";
import { WorkspaceJoin } from "./WorkspaceJoin";
import {
  WorkspaceAccessError,
  type WorkspaceAccess,
  type WorkspaceDevice,
  type WorkspaceStateResult
} from "./workspaceAccess";
import { WorkspaceResetDialog } from "./WorkspaceResetDialog";
import { RESET_SUCCEEDED_CREATE_FAILED_COPY, resetErrorMessage } from "./workspaceResetCopy";
import { RemovedDeviceScreen } from "./RemovedDeviceScreen";
import { DeviceLinkNotice } from "./DeviceLinkNotice";
import { openDevices } from "./hosts/devicesEntry";
import { createLinkClient, type LinkClient } from "./link/client";
import { AddDeviceScreen } from "./link/AddDeviceScreen";
import { LinkDeviceScreen } from "./link/LinkDeviceScreen";
import { registerAddDeviceOpener } from "./link/addDeviceEntry";
import { isNativeWebview, resolveRelayTargets, resolveServiceUrls } from "./nativeUrls";
import { resumeRecoveryKeyRotationInvalidation } from "./recoveryKeyRotation";
import {
  createNativeControlPort,
  createWebControlPort,
  createWebControlIdentityStore,
  resolveControlRelayUrl,
  type ControlPort,
  type M1ChatControl,
  type NativeControlBridge,
  type WebControlPortOptions
} from "./remoteControl";
import type { ControlIdentityValueStore } from "./control/identity";

const DEV = import.meta.env.DEV === true;

export interface BillingPortComposition {
  readonly supplied?: BillingPort;
  readonly storePlatform: "android" | "ios" | null;
  readonly realm: PlatformRealm;
  readonly nativeWebview: boolean;
  readonly hasWindow: boolean;
}

/**
 * Picks the billing adapter for the running realm. Store platforms keep the
 * native store purchase bridge, desktop uses the Tauri bridge with an external
 * browser checkout, web keeps same-origin cookies, and an unresolved or
 * server-rendered surface has no billing port.
 */
export function resolveBillingPort({
  supplied,
  storePlatform,
  realm,
  nativeWebview,
  hasWindow
}: BillingPortComposition): BillingPort | null {
  if (supplied) return supplied;
  if (storePlatform !== null) return createNativeBillingClient({ platform: storePlatform });
  if (realm === "desktop") return createDesktopBillingClient();
  if (nativeWebview || !hasWindow) return null;
  return createWebBillingClient();
}

/**
 * Picks the native opener for the running realm. Desktop opens and reveals
 * approved workspace paths. Android has no workspace file manager, so it uses
 * mobile mode: pick a document through the system picker, then open the URI
 * that pick grants. iOS has no picker path, and web has no host commands.
 */
export function resolveWorkspaceOpen(
  realm: PlatformRealm,
  invoke: Invoke = defaultInvoke
): WorkspaceOpenPort | null {
  if (realm === "desktop") return createNativeWorkspaceOpen(invoke, "desktop");
  if (realm === "android") return createNativeWorkspaceOpen(invoke, "mobile");
  return null;
}

/** Stable empty list so a cert hook effect does not re-run every render. */
const NO_RELAY_URLS: readonly string[] = [];

/** How long a progress gate may sit before it admits the step is stuck. */
const GATE_SLOW_MS = 10_000;
/** First retry delay for a transient background device report. */
const REPORT_RETRY_BASE_MS = 5_000;
/** Ceiling for the exponential background report retry backoff. */
const REPORT_RETRY_MAX_MS = 60_000;

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])"
].join(",");

/**
 * Focusable descendants, with the visibility rule `M1Sheet` uses. A browser
 * reports zero client rects for a CSS-hidden control; test mocks do not
 * implement the method, so they stay focusable.
 */
function focusableWithin(container: HTMLElement | null): HTMLElement[] {
  if (container === null) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => {
      if (element.getAttribute("aria-hidden") === "true") return false;
      if (element.hasAttribute("hidden")) return false;
      if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
        return false;
      }
      return true;
    }
  );
}

/**
 * Keeps Tab inside a modal region.
 * `indexOf` returns -1 both when focus is outside the region and when it is on
 * the region itself, so both wrap.
 *
 * This is the second copy of the rule, after `M1Sheet`. The follow-up is one
 * shared focus-trap primitive; do not add another copy.
 */
function trapTabKey(event: KeyboardEvent<HTMLElement>, container: HTMLElement | null): void {
  if (event.key !== "Tab" || container === null) return;

  const focusable = focusableWithin(container);
  if (focusable.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }

  const active = typeof document === "undefined" ? null : document.activeElement;
  const index = active === null ? -1 : focusable.indexOf(active as HTMLElement);
  const next = event.shiftKey
    ? index <= 0
      ? focusable[focusable.length - 1]
      : focusable[index - 1]
    : index === -1 || index === focusable.length - 1
      ? focusable[0]
      : focusable[index + 1];

  event.preventDefault();
  next?.focus();
}

/** Reload, guarded so a renderer without a window can still run the handler. */
function reloadPage(): void {
  if (typeof window === "undefined") return;
  window.location.reload();
}

/**
 * True once a progress gate has been waiting longer than `delayMs`.
 *
 * `resetKey` restarts the clock. A retry keeps the gate mounted, so without a
 * key the new attempt would inherit the previous attempt's stall and announce
 * "taking longer than usual" the instant it starts.
 */
function useSlowGate(delayMs: number, resetKey: string | number): boolean {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, resetKey]);

  return slow;
}

/**
 * A modal surface the owner gate is drawn on.
 *
 * The gate renders over the signed-in shell, and the shell's own Sign out sits
 * behind the overlay. Two rules follow, both taken from `M1Sheet`: the covered
 * shell is made `inert` so no control behind the overlay stays in the tab order
 * or the accessibility tree, and Tab is trapped inside the surface and handed
 * back to whatever held focus when it closes. The surface itself takes focus on
 * mount so the change is announced rather than leaving focus behind the
 * overlay. React 18 does not render `inert`, so it is set on the host node.
 */
function GateSurface({
  children,
  testId,
  className,
  ariaLabel
}: {
  children: ReactNode;
  testId?: string;
  className: string;
  ariaLabel?: string;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const surface = surfaceRef.current;
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // `main` is the shell this gate is rendered inside. The gate's own column
    // contains the surface, so it is the one child left alone.
    const shell = surface?.closest("main") ?? null;
    const covered: HTMLElement[] = [];
    if (shell !== null) {
      for (const child of Array.from(shell.children)) {
        if (!(child instanceof HTMLElement) || child.contains(surface)) continue;
        if ((child as HTMLElement & { inert: boolean }).inert) continue;
        (child as HTMLElement & { inert: boolean }).inert = true;
        covered.push(child);
      }
    }

    surface?.focus({ preventScroll: true });

    return () => {
      for (const child of covered) (child as HTMLElement & { inert: boolean }).inert = false;
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (target !== null && target.isConnected) target.focus();
    };
  }, []);

  return (
    <div
      ref={surfaceRef}
      data-testid={testId}
      data-m1-app
      role={ariaLabel === undefined ? undefined : "region"}
      aria-label={ariaLabel}
      tabIndex={-1}
      onKeyDown={(event) => {
        const surface = surfaceRef.current;
        // A portalled dialog is a React child of this surface but a DOM child
        // of `document.body`. Its keys bubble through the React tree without
        // entering the surface's subtree, so only a key targeted inside the
        // surface belongs to this trap.
        // `defaultPrevented` cannot stand in for the check: Radix only
        // prevents at its own boundary, so a mid-dialog Tab would still be
        // stolen and pulled back out to the page.
        if (surface === null || !surface.contains(event.target as Node)) return;
        trapTabKey(event, surface);
      }}
      className={className}
    >
      {children}
    </div>
  );
}

function OwnerPage({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <GateSurface
      testId={testId}
      className="fixed inset-0 z-40 overflow-y-auto bg-m1-canvas text-m1-ink"
    >
      <div className="flex min-h-full justify-center px-6 pb-[calc(var(--m1-safe-b)+64px)] pt-[calc(var(--m1-safe-t)+96px)]">
        <div className="w-full max-w-[30rem]">
          <M1Wordmark size="md" className="mb-4" />
          {children}
        </div>
      </div>
    </GateSurface>
  );
}

/**
 * Evolu becomes the source of truth once an owner is ready. Clear any
 * pre-Evolu plaintext transcript for this account so it cannot linger.
 */
function clearLegacyTranscript(userId: string): void {
  try {
    if (typeof window === "undefined") return;
    clearConversationStore(window.localStorage, userId);
  } catch {
    // A blocked localStorage must not prevent the Evolu path from opening.
  }
}

/**
 * The status route's owner. The realm decides: the native shell forwards a
 * signed body, the web signs with its cookie session.
 */
type DeviceStatusSource =
  | { readonly realm: "native"; readonly port: DeviceStatusPort }
  | { readonly realm: "web"; readonly port: DevicesPort };

/** Optional test/native overrides for mobile push registration. */
export interface M1AppPushPorts {
  readonly bridge?: PushNativeBridge;
  readonly store?: PushRegistrationStore;
  readonly fetch?: PushFetch;
  readonly tokenProvider?: TokenProvider;
  readonly appFocus?: AppFocusSource;
  readonly pushOrigin?: string;
  readonly openConversation?: (conversationId: string) => boolean | void;
  readonly onInAppNotification?: (target: PushNotificationTarget) => void;
}

/** Test seams only. Production leaves every port at its default. */
export interface M1AppPorts {
  readonly auth?: AuthPort;
  readonly push?: M1AppPushPorts;
  /** The realm's file mechanism; defaults to the composition root's platform. */
  readonly file?: FilePort;
  readonly connect?: typeof connectM1;
  readonly streamChat?: typeof streamM1Chat;
  /**
   * The webview store the accepted trust pins live in. Required: a shell that
   * forgets it would silently start no agent (the pin store reads as
   * unreadable), so the omission is a type error instead. Pass `null` only in a
   * test that deliberately has no storage.
   */
  readonly digestStorage: DigestStorage | null;
  readonly createAccountSecretKeyValueStore?: () => AccountSecretKeyValueStore;
  readonly checkAdmission?: typeof checkRelayAdmission;
  readonly checkAdmissions?: typeof checkRelayAdmissions;
  readonly passSource?: PassSource;
  readonly deviceCert?: DeviceCertPort;
  /**
   * Device-key status poll for the native shell, which forwards it because the
   * device key lives in the webview. The realm picks the source: this port is
   * only consulted in the native shell, and `devices` only on the web.
   */
  readonly deviceStatus?: DeviceStatusPort;
  /** Device registry; omitted in a realm with no cookie session (native/test). */
  readonly devices?: DevicesPort;
  /** Billing client; omitted in a realm with no cookie session (native/test). */
  readonly billing?: BillingPort;
  /** Feedback transport; resolved to the realm's adapter when omitted. */
  readonly feedback?: FeedbackPort;
  /** Test seam for the running realm; production detects the platform. */
  readonly platform?: Platform;
  readonly acquireRuntime?: typeof acquireM1EvoluRuntime;
  readonly disposeWorkspace?: (userId: string) => void;
  /** Disposes the owner's Evolu runtime; production uses the module lifecycle. */
  readonly disposeRuntime?: typeof disposeM1EvoluRuntime;
  /** Deletes the owner's local Evolu database; production uses OPFS. */
  readonly deleteEvoluDatabase?: typeof deleteM1EvoluDatabase;
  /** Test seam for the last-verified identity cache. */
  readonly offlineSession?: OfflineSessionStore;
  readonly relayReady?: () => boolean;
  readonly relayTargets?: readonly RelayTarget[];
  readonly relayWsUrls?: readonly string[];
  readonly relayWsUrl?: string;
  readonly relayConfigError?: string | null;
  readonly envelopeClient?: EnvelopeClient;
  readonly envelopeUrls?: readonly string[];
  readonly generateAccountSecret?: () => Uint8Array;
  readonly generateRecoveryKey?: () => Uint8Array;
  readonly createLinkClient?: (baseUrl: string) => LinkClient;
  /** Test seam; production computes the device class from pointer and UA. */
  readonly linkScanCapable?: boolean;
  /** Test seam; production waits `GATE_SLOW_MS` before a gate admits a stall. */
  readonly gateSlowMs?: number;
  /** Test seam; production retries a retryable admission after 15 s. */
  readonly admissionRetryMs?: number;
  /** Test seam; production retries a failed background report after 5 s. */
  readonly reportRetryMs?: number;
  /** Test seam; production refreshes a certificate 10 min before `notAfter`. */
  readonly certRefreshSkewMs?: number;
  /** Test seam for the web control identity store; production uses localStorage. */
  readonly controlIdentityStore?: ControlIdentityValueStore;
  /** Test seam for the web control port factory. */
  readonly createWebControlPort?: (options: WebControlPortOptions) => ControlPort;
  /** Test seam for native control bridge calls; production loads Tauri lazily. */
  readonly nativeControlBridge?: Partial<NativeControlBridge>;
  /** Test seam overriding the derived relay URL; null disables control. */
  readonly controlRelayUrl?: string | null;
  /**
   * One-workspace onboarding port. Omitted in a realm with no cookie session
   * (native/test), where onboarding falls back to the legacy create flow.
   */
  readonly workspaceAccess?: WorkspaceAccess;
}

function InlineError({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p
      role="alert"
      className={cn(
        "flex items-start gap-2 text-m1-sm leading-[1.1875rem] text-m1-danger",
        className
      )}
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function ProgressLine() {
  return (
    <span aria-hidden="true" className="mt-6 block h-px w-full overflow-hidden bg-m1-line">
      <span className="block h-px w-1/3 bg-m1-signal motion-safe:animate-pulse" />
    </span>
  );
}

/**
 * The signed-in address, shown by every owner gate.
 *
 * Destructive confirmations say "for this account", so the account has to be
 * named on the gate that opens them, not only on onboarding. It is
 * display-only and never reaches a log.
 */
function OwnerEmail({ email, className }: { email: string; className?: string }) {
  return (
    <p
      data-testid="m1-owner-email"
      className={cn("break-words text-pretty text-m1-xs text-m1-ink-3", className)}
    >
      Signed in as <span className="text-m1-ink-2">{email}</span>
    </p>
  );
}

function GateCard({
  title,
  body,
  detail,
  action,
  error,
  warning,
  slow,
  email,
  progress = false
}: {
  title: string;
  body: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  error?: string | null;
  warning?: string | null;
  /** Shown once a progress gate passes its threshold. */
  slow?: ReactNode;
  /** Display-only signed-in address, so a "for this account" reset names it. */
  email?: string | null;
  /** Loading gates carry a 1px progress line instead of a spinner. */
  progress?: boolean;
}) {
  return (
    <section data-testid="m1-workspace-gate" className="w-full">
      {warning ? (
        <div
          data-testid="m1-envelope-warning"
          className="mb-5 flex items-start gap-2 rounded-m1-md border border-m1-line bg-m1-surface px-3 py-2.5"
        >
          <span
            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-m1-warning"
            aria-hidden="true"
          />
          <p className="text-m1-sm text-m1-ink-2">{warning}</p>
        </div>
      ) : null}

      <div>
        <h1 className="text-balance font-sans text-m1-display font-semibold leading-[2.125rem] tracking-[-0.022em] text-m1-ink">
          {title}
        </h1>
        {email ? <OwnerEmail email={email} /> : null}
      </div>
      {/* A progress gate is a status: its line is announced when the step changes. */}
      <div
        data-testid="m1-gate-status"
        role={progress ? "status" : undefined}
        aria-live={progress ? "polite" : undefined}
        className="mt-2 max-w-[44ch] text-pretty text-m1-sm text-m1-ink-2"
      >
        {body}
      </div>
      {detail ? (
        <div className="mt-2 max-w-[44ch] text-pretty text-m1-xs leading-[1.125rem] text-m1-ink-3">
          {detail}
        </div>
      ) : null}
      {progress ? <ProgressLine /> : null}
      {slow}
      {action ? <div className="mt-6 flex">{action}</div> : null}
      {error ? <InlineError className="mt-4">{error}</InlineError> : null}
    </section>
  );
}

function OwnerLoading({
  slowMs,
  resetKey,
  email
}: {
  slowMs: number;
  resetKey: string | number;
  email: string | null;
}) {
  const slow = useSlowGate(slowMs, resetKey);

  return (
    <GateCard
      title="Opening your account"
      body="This only takes a moment."
      progress
      email={email}
      slow={
        slow ? (
          <SlowNotice actionLabel="Reload" onAction={reloadPage}>
            This is taking longer than usual. Your account hasn't opened yet.
          </SlowNotice>
        ) : null
      }
    />
  );
}

function HistoryOpening({
  warning,
  slowMs,
  resetKey,
  email
}: {
  warning: string | null;
  slowMs: number;
  resetKey: string | number;
  email: string | null;
}) {
  const slow = useSlowGate(slowMs, resetKey);

  return (
    <GateCard
      title="Opening encrypted history"
      body="Getting your threads ready. This can take a moment."
      warning={warning}
      progress
      email={email}
      slow={
        slow ? (
          <SlowNotice actionLabel="Reload" onAction={reloadPage}>
            This is taking longer than usual. Your saved threads haven't opened yet.
          </SlowNotice>
        ) : null
      }
    />
  );
}

function OwnerUnavailable({ message, email }: { message: string; email: string | null }) {
  return (
    <GateCard
      title="Cottage can't save on this device"
      body={message}
      email={email}
      detail="Cottage can't save your threads on this device, so it stopped rather than lose them. Allow this site to store data, then reload."
      action={
        <M1Button
          type="button"
          variant="secondary"
          size="lg"
          onClick={() => window.location.reload()}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Reload
        </M1Button>
      }
    />
  );
}

function OwnerCorrupt({
  message,
  onStartOver,
  busy,
  email,
  error
}: {
  message: string;
  onStartOver: () => void;
  busy: boolean;
  email: string | null;
  error?: string | null;
}) {
  return (
    <GateCard
      title="Cottage can't unlock this device"
      body={message}
      email={email}
      detail="Starting over clears Cottage's saved key on this device. Your other devices will be signed out and must sign in again. Threads saved elsewhere are not deleted."
      action={
        <DestructiveAction
          triggerLabel="Start over"
          dialogTitle="Start over?"
          description="This removes your saved sign-in from this device. Your other devices will need to sign in again. It can't be undone."
          cancelLabel="Keep record"
          confirmLabel="Start over"
          busy={busy}
          onConfirm={onStartOver}
        />
      }
      error={error}
    />
  );
}

function LegacyOwnerReset({
  onReset,
  busy,
  email,
  error
}: {
  onReset: () => void;
  busy: boolean;
  email: string | null;
  error?: string | null;
}) {
  return (
    <GateCard
      title="This device was set up with an older version of Cottage"
      email={email}
      body="This browser still holds an older recovery record. Cottage can't read it, so continuing would hide the threads you already have."
      detail={
        <>
          <p>
            The one-time pre-release reset deletes only this account's old recovery record in this
            browser. Your other devices are signed out and must sign in again. You'll set up a new
            account and a new recovery key next.
          </p>
          <p className="mt-2">
            If you need your old threads, stop here and open them on a device that still uses the
            older version before resetting.
          </p>
        </>
      }
      action={
        <DestructiveAction
          triggerLabel="Reset this account and start over"
          dialogTitle="Reset this account?"
          description="This removes your saved sign-in from this device. Your other devices will need to sign in again. It can't be undone."
          cancelLabel="Keep record"
          confirmLabel="Reset and start over"
          busy={busy}
          onConfirm={onReset}
        />
      }
      error={error}
    />
  );
}

function NoticeBlock({
  tone,
  children,
  action
}: {
  tone: "danger" | "warning";
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className="mt-4 flex items-start gap-2 rounded-m1-md border border-m1-line bg-m1-surface px-3 py-2.5"
    >
      <span
        className={cn(
          "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full",
          tone === "danger" ? "bg-m1-danger" : "bg-m1-warning"
        )}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <p className="text-m1-sm text-m1-ink">{children}</p>
        {action ? <div className="mt-2">{action}</div> : null}
      </div>
    </div>
  );
}

/**
 * The way out of a gate that has stopped making progress. It is a `status`
 * region, so the admission is announced rather than silently appearing.
 */
function SlowNotice({
  actionLabel,
  onAction,
  children
}: {
  actionLabel: string;
  onAction: () => void;
  children: ReactNode;
}) {
  return (
    <NoticeBlock
      tone="warning"
      action={
        <M1Button type="button" variant="secondary" size="md" onClick={onAction}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {actionLabel}
        </M1Button>
      }
    >
      {children}
    </NoticeBlock>
  );
}

/**
 * A destructive reset behind an explicit confirmation.
 *
 * The confirmation is inline, the device-revoke pattern: the trigger
 * is replaced by a `role="alertdialog"` region that names what is lost, moves
 * focus to the safe choice, traps Tab, and returns focus to the trigger when it
 * closes. Radix portals cannot mount in `react-test-renderer`, so the same
 * markup stays in the tree instead of opening a dialog.
 */
function DestructiveAction({
  triggerLabel,
  dialogTitle,
  description,
  cancelLabel,
  confirmLabel,
  busy,
  onConfirm
}: {
  triggerLabel: string;
  dialogTitle: string;
  description: string;
  cancelLabel: string;
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();
  const descriptionId = useId();
  const confirmRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreTriggerRef = useRef(false);

  // The trigger is unmounted while the confirmation is open, so returning focus
  // to it is a second step, and only a close that this component caused does it.
  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    if (!restoreTriggerRef.current) return;
    restoreTriggerRef.current = false;
    triggerRef.current?.focus();
  }, [confirming]);

  function closeConfirmation(): void {
    restoreTriggerRef.current = true;
    setConfirming(false);
  }

  // Back cancels the confirmation instead of leaving the page behind it.
  useBackDismiss(confirming, closeConfirmation);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) closeConfirmation();
      return;
    }

    if (event.key !== "Tab") return;
    // The gate surface traps Tab too; this region is nested inside it, so its
    // own trap has to consume the key before the outer one runs.
    event.stopPropagation();
    trapTabKey(event, confirmRef.current);
  }

  if (!confirming) {
    return (
      <M1Button
        ref={triggerRef}
        type="button"
        variant="danger"
        size="lg"
        onClick={() => setConfirming(true)}
        disabled={busy}
      >
        <RefreshCw className="h-4 w-4" aria-hidden="true" />
        {triggerLabel}
      </M1Button>
    );
  }

  return (
    <div
      ref={confirmRef}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex w-full flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-danger-soft p-4"
    >
      <div className="flex flex-col gap-1">
        <p id={titleId} className="text-m1-body font-semibold text-m1-ink">
          {dialogTitle}
        </p>
        <p id={descriptionId} className="text-pretty text-m1-sm text-m1-ink-2">
          {description}
        </p>
      </div>
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <M1Button
          ref={cancelRef}
          type="button"
          variant="secondary"
          onClick={closeConfirmation}
          disabled={busy}
        >
          {cancelLabel}
        </M1Button>
        <M1Button type="button" variant="danger" onClick={onConfirm} disabled={busy}>
          {confirmLabel}
        </M1Button>
      </div>
    </div>
  );
}

/**
 * The confirmation for replacing this account's sync registration.
 *
 * One surface serves both entries: Hosts → Link a device and the compact
 * composer notice. The copy names the exact consequence, and Cancel starts
 * focused so the destructive choice is never the default.
 */
function SyncRegistrationDialog({
  busy,
  onCancel,
  onConfirm
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    event.stopPropagation();
    trapTabKey(event, panelRef.current);
  }

  return (
    <div
      data-m1-app
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      data-testid="m1-sync-registration-dialog"
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[hsl(24_10%_10%/0.55)] p-4 text-m1-ink"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="flex w-full max-w-[440px] flex-col gap-4 rounded-m1-2xl border border-m1-line bg-m1-surface p-6 shadow-m1-dialog dark:shadow-none focus:outline-none"
      >
        <div className="flex flex-col gap-1.5">
          <h2
            id={titleId}
            className="font-sans text-m1-heading font-semibold tracking-[-0.015em] text-m1-ink"
          >
            Use this device for your account?
          </h2>
          <p id={descriptionId} className="text-pretty text-m1-sm leading-5 text-m1-ink-2">
            This makes this device the one that saves to your account. Other devices stop updating
            until you link them again or restore with your current recovery key. This can&apos;t be
            undone.
          </p>
        </div>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <M1Button
            ref={cancelRef}
            type="button"
            variant="secondary"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </M1Button>
          <M1Button type="button" variant="danger" onClick={onConfirm} disabled={busy}>
            Use this device
          </M1Button>
        </div>
      </div>
    </div>
  );
}

function SignOutAndClearDialog({
  busy,
  error,
  onCancel,
  onConfirm
}: {
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    event.stopPropagation();
    trapTabKey(event, panelRef.current);
  }

  return (
    <div
      data-m1-app
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      data-testid="m1-sign-out-clear-dialog"
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[hsl(24_10%_10%/0.55)] p-4 text-m1-ink"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="flex w-full max-w-[440px] flex-col gap-4 rounded-m1-2xl border border-m1-line bg-m1-surface p-6 shadow-m1-dialog dark:shadow-none focus:outline-none"
      >
        <div className="flex flex-col gap-1.5">
          <h2
            id={titleId}
            className="font-sans text-m1-heading font-semibold tracking-[-0.015em] text-m1-ink"
          >
            Sign out and clear this device?
          </h2>
          <div id={descriptionId} className="flex flex-col gap-1.5">
            <p className="text-pretty text-m1-sm leading-5 text-m1-ink-2">
              This deletes the threads saved on this device. This can&apos;t be undone.
            </p>
            <p className="text-pretty text-m1-sm leading-5 text-m1-ink-2">
              Sign in again to link this device.
            </p>
          </div>
        </div>
        {error === null ? null : (
          <p role="alert" className="text-m1-sm leading-[1.1875rem] text-m1-danger">
            {error}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <M1Button
            ref={cancelRef}
            type="button"
            variant="secondary"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </M1Button>
          <M1Button type="button" variant="danger" onClick={onConfirm} disabled={busy}>
            Sign out and clear
          </M1Button>
        </div>
      </div>
    </div>
  );
}

const RECOVERY_KEY_FILE_NAME = "cottage-recovery-key.txt";

/**
 * What one save attempt actually did.
 *
 * The outcomes mirror `FilePort`: the native dialog resolves `saved` only once
 * the bytes are on disk, a browser download can only ever be `requested`, the
 * iOS share sheet reports `shared` when the user completes an activity, a
 * dismissed surface wrote nothing, and a failed write carries the reason.
 */
export type RecoverySaveOutcome =
  | { readonly kind: "idle" }
  | { readonly kind: "saved" }
  | { readonly kind: "shared" }
  | { readonly kind: "requested" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed"; readonly reason: string };

/** The file the user saves: plain text, with the warning inside it. */
function recoveryKeyFile(grouped: string): ExportFile {
  return {
    fileName: RECOVERY_KEY_FILE_NAME,
    mime: "text/plain;charset=utf-8",
    parts: [
      [
        "Cottage recovery key",
        "",
        grouped,
        "",
        "Keep this key offline. It is shown once and cannot be recovered for you.",
        "This file is not encrypted."
      ].join("\n")
    ]
  };
}

/**
 * The screen's own outcome, mapped from the realm adapter's result. The port
 * reports what the platform did; this card only names it for the recovery key.
 */
async function saveRecoveryKeyWith(
  filePort: FilePort,
  file: ExportFile
): Promise<RecoverySaveOutcome> {
  const result = await filePort.save(file);
  switch (result.status) {
    case "saved":
      return { kind: "saved" };
    case "shared":
      return { kind: "shared" };
    case "requested":
      return { kind: "requested" };
    case "cancelled":
      return { kind: "cancelled" };
    default:
      return { kind: "failed", reason: result.reason };
  }
}

/**
 * Fallback for a render that was handed no port (a story, a unit test). It is
 * user-facing and fail-closed; production always passes the composition root's
 * `FilePort`.
 */
async function saveRecoveryKeyUnavailable(): Promise<RecoverySaveOutcome> {
  return { kind: "failed", reason: "Saving isn't available on this device." };
}

/** The button's visible label, and the state it names. */
function recoverySaveLabel(outcome: RecoverySaveOutcome): string {
  switch (outcome.kind) {
    case "saved":
      return "Saved";
    case "shared":
      return "Shared";
    case "failed":
      return "Couldn't save";
    default:
      // Nothing is known to be on disk, so the control still offers the action:
      // a blocked download and a dismissed dialog are both worth retrying. A
      // dispatched download or a cancellation is named in the status line, not
      // in the label; that split is deliberate on this surface.
      return "Save file";
  }
}

/**
 * What the platform reported, in words a sighted user can act on.
 *
 * "Requested" is not "saved": a browser owns the download once the click is
 * dispatched, and the same copy the export sheet ships says so. A failure
 * carries only the platform's fixed reason: a share that failed after its
 * sheet was presented may have left partial bytes at a destination, so this
 * card does not add "nothing was written" to that case.
 */
function recoverySaveCopy(outcome: RecoverySaveOutcome): string {
  switch (outcome.kind) {
    case "saved":
      return "Recovery key saved to a file.";
    case "shared":
      return "Recovery key shared.";
    case "requested":
      return "Download requested. If no file appears, your browser blocked it.";
    case "cancelled":
      return "Save cancelled. Nothing was written.";
    case "failed":
      return outcome.reason;
    default:
      return "";
  }
}

function RecoveryKeyBlock({
  recoveryKey,
  save = saveRecoveryKeyUnavailable,
  initialSave = { kind: "idle" }
}: {
  recoveryKey: string;
  /** Story and test seam: stands in for the platform save. */
  save?: (file: ExportFile) => Promise<RecoverySaveOutcome>;
  /** Story seam: the state the card opens in, so a story can show one. */
  initialSave?: RecoverySaveOutcome;
}) {
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState<RecoverySaveOutcome>(initialSave);
  const [saving, setSaving] = useState(false);
  const grouped = formatRecoveryKey(recoveryKey);
  const groups = grouped.split(" ").filter((group) => group !== "");
  const seenKey = useRef(recoveryKey);

  // A new key is a new thing to save. The confirmation must not survive it and
  // claim that the key now on screen was written. Only a change resets, so the
  // opening state a story or a test passes survives the first render.
  useEffect(() => {
    if (seenKey.current === recoveryKey) return;
    seenKey.current = recoveryKey;
    setCopied(false);
    setSaved({ kind: "idle" });
  }, [recoveryKey]);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(grouped);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const saveLabel = saving ? "Saving…" : recoverySaveLabel(saved);
  const saveCopy = recoverySaveCopy(saved);

  // The outcome is whatever the platform answered. Nothing here is set before
  // the await resolves, so no state can claim a write that has not happened.
  // The in-flight flag also keeps a double tap from opening two dialogs or
  // share sheets (the shell would answer the second with `share-open`).
  const write = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      setSaved(await save(recoveryKeyFile(grouped)));
    } catch {
      setSaved({ kind: "failed", reason: "The file couldn't be saved." });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-6 flex flex-col gap-4">
      {/* Kept as a single text node for assistive tech and copy-free tests. */}
      <code data-testid="m1-recovery-key" className="m1-sr-only">
        {grouped}
      </code>
      <div aria-hidden="true" className="flex flex-wrap justify-center gap-2">
        {/* Thirteen four-character groups never fill four columns, so a grid
            left the last chip alone in the corner. A centred wrap keeps the
            short final row deliberate at every width. */}
        {groups.map((group, index) => (
          <span
            key={`${group}-${index}`}
            className="m1-mono m1-tabular flex h-10 w-[calc((100%-1.5rem)/4)] min-w-0 items-center justify-center rounded-m1-sm bg-m1-surface-2 text-m1-sm font-semibold leading-[1.125rem] tracking-[0.06em] text-m1-ink"
          >
            {group}
          </span>
        ))}
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            className="relative after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
            onClick={() => void copy()}
            aria-label="Copy recovery key"
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            {copied ? "Copied" : "Copy"}
          </M1Button>
          {/*
            The accessible name is the visible state, prefixed by what it acts
            on. WCAG 2.5.3 asks the visible text to appear in the name, and this
            label does change; a fixed "Save recovery key to a file" would stop
            matching the moment it read "Saved" or "Couldn't save".
          */}
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            className="relative after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
            onClick={() => void write()}
            aria-label={`Recovery key: ${saveLabel}`}
            aria-busy={saving}
            disabled={saving}
            data-testid="m1-recovery-save"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {saveLabel}
          </M1Button>
        </div>
        {/* The file's security fact sits with the control that writes it. */}
        <p className="text-pretty text-m1-2xs leading-4 text-m1-ink-2">
          This file is not encrypted. Keep the recovery key offline.
        </p>
        {/*
          The outcome is visible, not just announced. "Download requested" is the
          only thing a browser can honestly report, and a sighted user needs to
          read it as much as a screen reader does. The live region stays mounted
          while idle — as `sr-only`, so the resting card keeps its exact layout —
          because a region that appears with its text already in it is not
          reliably announced.
        */}
        <p
          data-testid="m1-recovery-save-status"
          role="status"
          className={cn(
            "text-pretty text-m1-2xs leading-4 text-m1-ink-2",
            saved.kind === "idle" && "sr-only"
          )}
        >
          {saveCopy}
        </p>
      </div>
    </div>
  );
}

export function Onboarding({
  onCreated,
  onRestored,
  onLink,
  onReset,
  recoveryOpen = false,
  busy,
  error,
  email = null,
  mode,
  devices
}: {
  onCreated: () => void;
  onRestored: (recoveryKey: string) => void;
  onLink: () => void;
  onReset?: () => void;
  recoveryOpen?: boolean;
  busy: boolean;
  error?: string | null;
  /** Display-only signed-in address; omitted when the session has none. */
  email?: string | null;
  /** "create" hides link/recovery; "join" hides create. Omitted shows both. */
  mode?: "create" | "join";
  /** Known device roster for the join screen. */
  devices?: readonly WorkspaceDevice[];
}) {
  const [recoveryKey, setRecoveryKey] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(recoveryOpen);

  if (mode === "join") {
    return (
      <OwnerPage>
        <WorkspaceJoin
          email={email}
          devices={devices ?? []}
          busy={busy}
          error={error}
          onLink={onLink}
          onRestored={onRestored}
          onReset={onReset}
        />
      </OwnerPage>
    );
  }

  if (mode === "create") {
    return <CreateAccountOnboarding busy={busy} error={error} onRetry={onCreated} />;
  }

  return (
    <OwnerPage>
      <section data-testid="m1-workspace-gate" className="w-full">
        <div className="flex flex-col gap-2">
          <h1 className="text-balance font-sans text-m1-display font-semibold leading-[2.375rem] tracking-[-0.022em] text-m1-ink">
            Start using Cottage
          </h1>
          <p className="text-pretty text-m1-sm text-m1-ink-2">
            Your threads are private. Next you'll get a recovery key that brings them back on a new
            device.
          </p>
          {email === null ? null : <OwnerEmail email={email} />}
        </div>

        <div className="mt-8 border-t border-m1-line pt-5">
          <M1Button type="button" size="lg" className="w-full" onClick={onCreated} disabled={busy}>
            Create account
          </M1Button>
          <p className="mt-2 text-m1-2xs leading-4 text-m1-ink-3">Start fresh on this device.</p>
        </div>

        {mode !== "create" ? (
          <>
            <div className="mt-6 border-t border-m1-line pt-5">
              <M1Button
                type="button"
                size="lg"
                variant="secondary"
                className="w-full"
                onClick={onLink}
                disabled={busy}
              >
                Link this device
              </M1Button>
              <p className="mt-2 text-m1-2xs leading-4 text-m1-ink-3">
                Use a code from a device that's already signed in.
              </p>
            </div>

            <div className="mt-6 border-t border-m1-line pt-2">
              <M1Button
                type="button"
                variant="ghost"
                size="lg"
                className="w-full justify-between"
                onClick={() => setDetailsOpen((open) => !open)}
                aria-expanded={detailsOpen}
                aria-controls="m1-recovery-form"
                disabled={busy}
              >
                Use recovery key
                <ChevronDown
                  className={cn(
                    "h-4 w-4 transition-transform duration-120 ease-m1-out",
                    detailsOpen && "rotate-180"
                  )}
                  aria-hidden="true"
                />
              </M1Button>

              <div id="m1-recovery-form" className={detailsOpen ? "mt-4" : "hidden"}>
                <label
                  htmlFor="m1-recovery-key-input"
                  className="mb-1.5 block text-m1-xs font-medium text-m1-ink-2"
                >
                  Recovery key
                </label>
                <textarea
                  id="m1-recovery-key-input"
                  aria-label="Recovery key"
                  value={recoveryKey}
                  onChange={(event) => setRecoveryKey(event.target.value)}
                  rows={3}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="Enter your recovery key"
                  className="m1-mono flex min-h-[5.5rem] w-full rounded-m1-md border border-m1-line-strong bg-m1-surface px-3 py-2 text-m1-xs leading-[1.125rem] text-m1-ink transition-[border-color] duration-120 ease-m1-out placeholder:text-m1-ink-3 focus:border-m1-signal-text focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-m1-signal-text"
                />
                <M1Button
                  type="button"
                  variant="secondary"
                  size="lg"
                  className="mt-3 w-full"
                  disabled={busy || recoveryKey.trim() === ""}
                  onClick={() => onRestored(recoveryKey)}
                >
                  Restore
                </M1Button>
              </div>
            </div>
          </>
        ) : null}

        {error ? <InlineError className="mt-4">{error}</InlineError> : null}
      </section>
    </OwnerPage>
  );
}

/**
 * A decorative view of the chat shell behind the recovery-key card. Shapes
 * only: no conversation text and no account data.
 */
function RecoveryChatBackdrop() {
  const sidebarRows = ["w-3/4", "w-5/6", "w-2/3", "w-1/2", "w-4/5"];
  return (
    <div
      aria-hidden="true"
      data-testid="m1-recovery-backdrop"
      className="pointer-events-none fixed inset-0 overflow-hidden bg-m1-canvas"
    >
      <div className="flex h-full w-full scale-[1.02] blur-[3px]">
        <div className="hidden w-[var(--m1-sidebar-w)] shrink-0 flex-col gap-4 border-r border-m1-line bg-m1-rail px-3 py-4 md:flex">
          <div className="flex items-center gap-2 px-2">
            <div className="h-6 w-6 rounded-m1-sm bg-m1-surface-2" />
            <div className="h-3 w-20 rounded-full bg-m1-line-strong" />
          </div>
          <div className="flex flex-col gap-2">
            <div className="h-8 w-full rounded-m1-sm bg-m1-surface-2" />
            <div className="flex h-8 items-center gap-2 rounded-m1-sm px-2">
              <div className="h-4 w-4 rounded-m1-xs bg-m1-line-strong" />
              <div className="h-2.5 w-24 rounded-full bg-m1-line-strong" />
            </div>
          </div>
          <div className="flex flex-col gap-2 border-t border-m1-line pt-4">
            {sidebarRows.map((width, index) => (
              <div
                key={index}
                className={cn(
                  "flex h-8 items-center gap-2 rounded-m1-sm px-2",
                  index === 0 && "bg-m1-surface-2"
                )}
              >
                <div className="h-3.5 w-3.5 shrink-0 rounded-m1-xs bg-m1-line-strong" />
                <div className={cn("h-2.5 rounded-full bg-m1-line-strong", width)} />
              </div>
            ))}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col bg-m1-canvas">
          <div className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-m1-line px-4 md:px-6">
            <div className="flex min-w-0 items-center gap-2">
              <div className="h-4 w-4 rounded-m1-xs bg-m1-line-strong md:hidden" />
              <div className="h-3 w-40 rounded-full bg-m1-line-strong" />
            </div>
            <div className="flex items-center gap-2">
              <div className="h-7 w-16 rounded-full bg-m1-surface-2" />
              <div className="h-7 w-7 rounded-full bg-m1-surface-2" />
            </div>
          </div>

          <div className="mx-auto flex w-full max-w-[896px] flex-1 flex-col overflow-hidden px-4 py-6 md:px-6">
            <div className="mx-auto flex w-full max-w-[644px] flex-col gap-8">
              <div className="flex justify-end">
                <div className="h-10 w-56 max-w-[70%] rounded-m1-bubble border border-m1-line bg-m1-user" />
              </div>
              <div className="flex flex-col gap-2">
                <div className="h-3 w-full rounded-full bg-m1-line-strong" />
                <div className="h-3 w-11/12 rounded-full bg-m1-line-strong" />
                <div className="h-3 w-3/4 rounded-full bg-m1-line-strong" />
              </div>
              <div className="flex justify-end">
                <div className="h-9 w-44 max-w-[60%] rounded-m1-bubble border border-m1-line bg-m1-user" />
              </div>
              <div className="flex flex-col gap-2">
                <div className="h-3 w-5/6 rounded-full bg-m1-line-strong" />
                <div className="h-3 w-full rounded-full bg-m1-line-strong" />
                <div className="h-3 w-2/3 rounded-full bg-m1-line-strong" />
              </div>
            </div>
          </div>

          <div className="mx-auto flex w-full max-w-[816px] flex-col gap-2 px-4 pb-6 md:px-6">
            <div className="flex min-h-[96px] w-full flex-col rounded-m1-2xl border border-m1-line-strong bg-m1-surface shadow-m1-composer">
              <div className="flex flex-1 flex-col gap-2 p-4">
                <div className="h-3 w-2/3 rounded-full bg-m1-line-strong" />
                <div className="h-3 w-1/3 rounded-full bg-m1-line" />
              </div>
              <div className="flex items-center justify-between gap-2 px-4 pb-3">
                <div className="flex items-center gap-2">
                  <div className="h-7 w-7 rounded-full bg-m1-surface-2" />
                  <div className="h-7 w-7 rounded-full bg-m1-surface-2" />
                  <div className="h-7 w-20 rounded-full bg-m1-surface-2" />
                </div>
                <div className="h-7 w-7 rounded-full bg-m1-signal" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="absolute inset-0 bg-[hsl(var(--m1-scrim))] opacity-40" />
    </div>
  );
}

/**
 * Production create onboarding: the account is created automatically, so the
 * only states are a quiet loading card and an error card with retry, both over
 * the same blurred chat backdrop as the recovery-key card.
 */
function CreateAccountOnboarding({
  busy,
  error,
  onRetry
}: {
  busy: boolean;
  error?: string | null;
  onRetry: () => void;
}) {
  const failed = !busy && error !== undefined && error !== null;
  const statusCopy = failed ? "Account setup failed" : "Creating your account";
  return (
    <GateSurface
      testId="m1-create-onboarding"
      ariaLabel={statusCopy}
      className="fixed inset-0 z-40 overflow-y-auto bg-m1-canvas text-m1-ink"
    >
      <RecoveryChatBackdrop />
      <p role="status" className="m1-sr-only">
        {statusCopy}
      </p>
      <div className="relative flex min-h-full items-center justify-center px-4 py-6">
        <section
          data-testid="m1-create-card"
          aria-busy={failed ? undefined : true}
          className="w-full max-w-[30rem] animate-in fade-in-0 slide-in-from-bottom-1 rounded-m1-2xl border border-m1-line bg-m1-surface p-6 shadow-m1-dialog duration-260 ease-m1-out motion-reduce:animate-none dark:shadow-none"
        >
          {failed ? (
            <div className="flex flex-col gap-4">
              <InlineError>{error}</InlineError>
              <M1Button
                type="button"
                variant="primary"
                size="lg"
                className="w-full"
                onClick={onRetry}
                disabled={busy}
              >
                Try again
              </M1Button>
            </div>
          ) : (
            <span aria-hidden="true" className="block h-px w-full overflow-hidden bg-m1-line">
              <span className="block h-px w-1/3 bg-m1-signal motion-safe:animate-pulse" />
            </span>
          )}
        </section>
      </div>
    </GateSurface>
  );
}

export function RecoveryKeyReveal({
  recoveryKey,
  envelopeSaved,
  envelopeError,
  envelopeWarning,
  onRetryEnvelope,
  onConfirm,
  busy,
  error,
  save,
  initialSave
}: {
  recoveryKey: string;
  envelopeSaved: boolean;
  envelopeError: string | null;
  envelopeWarning: string | null;
  onRetryEnvelope: () => void;
  onConfirm: () => void;
  busy: boolean;
  error?: string | null;
  /** Story and test seam: stands in for the platform save. */
  save?: (file: ExportFile) => Promise<RecoverySaveOutcome>;
  /** Story seam: the save state the card opens in. */
  initialSave?: RecoverySaveOutcome;
}) {
  const [confirmed, setConfirmed] = useState(false);

  return (
    <GateSurface
      testId="m1-recovery-key-reveal"
      className="fixed inset-0 z-40 overflow-y-auto bg-m1-canvas text-m1-ink"
    >
      <RecoveryChatBackdrop />
      <div className="relative flex min-h-full items-center justify-center px-4 py-6">
        <section className="w-full max-w-[30rem] animate-in fade-in-0 slide-in-from-bottom-1 rounded-m1-2xl border border-m1-line bg-m1-surface p-6 shadow-m1-dialog duration-260 ease-m1-out motion-reduce:animate-none dark:shadow-none">
          <h1 className="text-balance font-sans text-m1-display font-semibold leading-[2.125rem] tracking-[-0.022em] text-m1-ink">
            Save your recovery key
          </h1>

          <RecoveryKeyBlock recoveryKey={recoveryKey} save={save} initialSave={initialSave} />

          {envelopeError !== null && (
            <NoticeBlock
              tone="danger"
              action={
                <M1Button
                  type="button"
                  variant="secondary"
                  size="md"
                  onClick={onRetryEnvelope}
                  disabled={busy}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  Try saving again
                </M1Button>
              }
            >
              {envelopeError}
            </NoticeBlock>
          )}

          {envelopeWarning !== null && (
            <NoticeBlock
              tone="warning"
              action={
                <M1Button
                  type="button"
                  variant="secondary"
                  size="md"
                  onClick={onRetryEnvelope}
                  disabled={busy}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  Try again
                </M1Button>
              }
            >
              {envelopeWarning}
            </NoticeBlock>
          )}

          <label className="mt-5 flex min-h-11 items-center gap-2.5 text-m1-sm text-m1-ink">
            <input
              type="checkbox"
              className="h-4 w-4 shrink-0 rounded-m1-sm border-m1-line-strong accent-m1-signal"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>I saved it</span>
          </label>

          <M1Button
            type="button"
            size="lg"
            className="mt-5 w-full"
            onClick={onConfirm}
            disabled={!confirmed || !envelopeSaved || busy}
          >
            Continue
          </M1Button>

          {error ? <InlineError className="mt-4">{error}</InlineError> : null}
        </section>
      </div>
    </GateSurface>
  );
}

function RecoveryKeyNeedsConfirmation({
  onConfirm,
  onStartOver,
  busy,
  email = null,
  error
}: {
  onConfirm: () => void;
  onStartOver: () => void;
  busy: boolean;
  /** Display-only signed-in address; omitted when the session has none. */
  email?: string | null;
  error?: string | null;
}) {
  return (
    <OwnerPage>
      <section className="w-full">
        <h1 className="text-balance font-sans text-m1-display font-semibold leading-[2.125rem] tracking-[-0.022em] text-m1-ink">
          Recovery key not confirmed
        </h1>
        <p className="mt-2 max-w-[42ch] text-pretty text-m1-sm text-m1-ink-2">
          Continue if you saved it. Otherwise start over.
        </p>
        {email === null ? null : <OwnerEmail email={email} />}
        <div className="mt-6 grid gap-2">
          <M1Button type="button" size="lg" className="w-full" onClick={onConfirm} disabled={busy}>
            Continue
          </M1Button>
          <DestructiveAction
            triggerLabel="Start over"
            dialogTitle="Start over?"
            description="This removes your saved sign-in from this device. Your other devices will need to sign in again. It can't be undone."
            cancelLabel="Keep record"
            confirmLabel="Start over"
            busy={busy}
            onConfirm={onStartOver}
          />
        </div>
        {error ? <InlineError className="mt-4">{error}</InlineError> : null}
      </section>
    </OwnerPage>
  );
}

type OwnerView =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly userId: string | null }
  | { readonly status: "unavailable"; readonly userId: string; readonly message: string }
  | { readonly status: "corrupt"; readonly userId: string; readonly message: string }
  | { readonly status: "legacy"; readonly userId: string }
  | {
      readonly status: "onboarding";
      readonly userId: string;
      /** "create": first-device (no link/recovery). "join": account already has a workspace. */
      readonly mode?: "create" | "join";
      /** Known devices for the join screen. */
      readonly devices?: readonly WorkspaceDevice[];
    }
  | { readonly status: "workspace-checking"; readonly userId: string }
  | {
      readonly status: "workspace-check-error";
      readonly userId: string;
      /** True when the session expired (401/403); renders sign-in copy, not connection copy. */
      readonly expired?: boolean;
    }
  | {
      readonly status: "workspace-setup-incomplete";
      readonly userId: string;
      readonly hasLocalPending: boolean;
    }
  | { readonly status: "workspace-resetting"; readonly userId: string; readonly retryable: boolean }
  | { readonly status: "workspace-reset-claim"; readonly userId: string }
  | {
      readonly status: "workspace-pending";
      readonly userId: string;
      readonly appOwner: AppOwner;
      readonly accountSecret: Uint8Array;
      readonly locator: string;
      readonly envelopeVersion: number;
      readonly envelopeScope: string;
      readonly envelope: Uint8Array;
      readonly recoveryKey: string;
      readonly recordCreatedAt: string;
    }
  | { readonly status: "linking"; readonly userId: string }
  | {
      readonly status: "reveal";
      readonly userId: string;
      readonly appOwner: AppOwner;
      readonly accountSecret: Uint8Array;
      readonly locator: string;
      readonly envelopeVersion: number;
      readonly recoveryKey: string;
      readonly envelope: Uint8Array;
      /** Creation timestamp of the record this flow wrote. */
      readonly recordCreatedAt: string;
      readonly envelopeSaved: boolean;
      readonly envelopeError: string | null;
      readonly envelopeWarning: string | null;
      /** Scope that ties the envelope write to a workspace; absent on the legacy flow. */
      readonly envelopeScope?: string | null;
    }
  | {
      readonly status: "needs-confirmation";
      readonly userId: string;
      readonly appOwner: AppOwner;
      readonly accountSecret: Uint8Array;
      readonly record: AccountSecretRecord;
    }
  | {
      readonly status: "ready";
      readonly userId: string;
      readonly appOwner: AppOwner;
      readonly accountSecret: Uint8Array;
      readonly warning: string | null;
      /** True when this device received the secret by linking, not an envelope. */
      readonly linked: boolean;
    };

type StoreState =
  | { readonly status: "idle" }
  | { readonly status: "ready"; readonly userId: string; readonly store: AccountSecretStore }
  | { readonly status: "error"; readonly userId: string; readonly message: string };

type AdmissionState =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | {
      readonly status: "admitted";
      readonly mode: "dev" | "pass";
      readonly registeredRelays?: readonly string[];
      readonly pendingRelays?: readonly { readonly label: string; readonly message: string }[];
      readonly blockedRelays?: readonly {
        readonly label: string;
        readonly reason: AdmissionBlockedReason;
        readonly message: string;
      }[];
    }
  | {
      readonly status: "blocked";
      readonly reason: AdmissionBlockedReason;
      readonly message: string;
    }
  | {
      readonly status: "retryable";
      readonly reason: AdmissionRetryableReason;
      readonly message: string;
    }
  | { readonly status: "error"; readonly message: string };

function envelopeErrorText(error: unknown): string {
  if (error instanceof EnvelopeClientError) {
    switch (error.code) {
      case "not-found":
        return "Nothing was found for this recovery key. Check the key and try again. No new account was created.";
      case "rate-limited":
        return "Too many attempts. Wait a moment and try again.";
      case "unavailable":
        return "Cottage's service is unavailable. Your recovery key is unchanged; try again when it's reachable.";
      case "misdirected":
        return "Cottage can't reach the server. Try again later.";
      case "stale-version":
        return "A newer copy already exists for this account. Nothing was overwritten.";
      case "rollback":
        return "This recovery key is older than the data saved here, so restoring is blocked to keep you safe. Contact support.";
      case "conflict":
        return "Something changed while saving. Nothing was overwritten.";
      case "payload-too-large":
        return "The response was too large to open. Nothing was changed.";
      case "invalid-request":
        return "Cottage couldn't use this recovery key. Check it and try again.";
      case "scope-deleted":
        return "This account was reset. Set up again.";
      default:
        return "Cottage's service returned an unexpected response. Restore is blocked.";
    }
  }
  if (error instanceof Error && /timed out/i.test(error.message)) {
    return "The request timed out. Try again.";
  }
  return "Cottage's service could not be reached. Try again.";
}

function restoreErrorText(error: unknown): string {
  if (error instanceof EnvelopeClientError) return envelopeErrorText(error);
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "checksum") {
      return "That recovery key isn't valid. Check it and try again.";
    }
    if (code === "invalid-recovery-key") {
      return "That recovery key isn't valid. Check it and try again. No new account was created.";
    }
    if (code === "wrong-key") {
      return "This recovery key doesn't match the saved account. No new account was created.";
    }
    if (code === "tampered-header") {
      return "The saved account couldn't be opened safely. Restore is blocked; no new account was created.";
    }
    if (code === "unsupported-version" || code === "unsupported-kdf") {
      return "The saved account uses a format this version doesn't support. Restore is blocked.";
    }
    if (code === "invalid-envelope") {
      return "The saved account couldn't be opened. Restore is blocked; no new account was created.";
    }
  }
  return "The saved account couldn't be opened. Restore is blocked; no new account was created.";
}

function joinRestoreErrorText(error: unknown): string {
  if (error instanceof EnvelopeClientError) {
    if (
      error.code === "unavailable" ||
      error.code === "rate-limited" ||
      error.code === "misdirected"
    ) {
      return "Couldn't reach Cottage. Check your connection and try again.";
    }
    return "That key didn't work. Check you pasted all of it.";
  }
  if (error instanceof Error && /timed out/i.test(error.message)) {
    return "Couldn't reach Cottage. Check your connection and try again.";
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string"
  ) {
    return "That key didn't work. Check you pasted all of it.";
  }
  return "Couldn't reach Cottage. Check your connection and try again.";
}

function decodeStoredSecret(record: AccountSecretRecord): Uint8Array {
  const binary = atob(record.accountSecret.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export const WORKSPACE_FOLDER_PICKER_COMMAND = "agent_pick_workspace_root";

/** The host picker's canonical reply, or null for a cancelled or ill-typed one. */
export function parseWorkspaceFolderChoice(picked: unknown): string | null {
  return typeof picked === "string" && picked.trim() !== "" ? picked : null;
}

/**
 * The desktop folder picker. Only the host command knows the native dialog: it
 * validates the chosen directory, canonicalises it, and approves that exact
 * root in process memory. The renderer supplies no path and cannot approve one.
 */
export function createWorkspaceFolderPicker(invoke: Invoke): FolderPickerPort {
  return {
    async pick(): Promise<string | null> {
      return parseWorkspaceFolderChoice(await invoke(WORKSPACE_FOLDER_PICKER_COMMAND, {}));
    }
  };
}

export function M1App({
  ports,
  nativeSignIn,
  nativePassword,
  nativeOAuth
}: {
  readonly ports: M1AppPorts;
  /** Native device sign-in; omitted by the web M1 entry. */
  readonly nativeSignIn?: NativeDeviceSignIn;
  /** Native email and password; omitted by the web M1 entry. */
  readonly nativePassword?: NativePasswordSignIn;
  /** Native Google handoff; omitted by the web M1 entry. */
  readonly nativeOAuth?: NativeOAuthSignIn;
}) {
  const authPort = ports.auth;
  // The same default `M1Chat` hands to `useM1Auth`, so a session read here sees
  // the account the gate is being shown for.
  const sessionPort = authPort ?? betterAuthClient;
  // Detection has run before this mounts. Resolve the realm's ports once, at
  // the platform boundary, and hand the same ones down.
  const platform = useMemo(() => ports.platform ?? createPlatform(), [ports.platform]);
  // Android's system Back is a UI event, not a navigation: one listener closes
  // the top surface and leaves the app only when nothing is open.
  useEffect(() => installNativeBack(), []);
  const filePort = useMemo(() => ports.file ?? platform.file, [platform, ports.file]);
  const saveRecoveryKey = useCallback(
    (file: ExportFile) => saveRecoveryKeyWith(filePort, file),
    [filePort]
  );
  const gateSlowMs = ports.gateSlowMs ?? GATE_SLOW_MS;
  const connect = ports.connect;
  const streamChat = ports.streamChat;
  const digestStorage = ports.digestStorage;
  /**
   * The commands the chat drives. Built on every native shell, so the phone
   * runs the same session the desk does; the web and an unresolved shell build
   * none and the `agent` prop below stays null there.
   */
  const agentRealm = useMemo(() => agentRealmFor(contractRealm(platform.realm)), [platform]);
  const agentCommands = useMemo(
    () =>
      agentRealm === null
        ? null
        : createAgentCommands({
            invoke: defaultInvoke,
            storage: digestStorage ?? null,
            proxyUrl: M1_PROXY_URL,
            localBash: platform.realm === "desktop",
            webSearch: true
          }),
    [agentRealm, digestStorage, platform.realm]
  );
  /**
   * The commands that reach another host over SSH. Built only for the desktop
   * shell; the phone and browser shells build none, so their pickers offer no
   * host rows or remote actions.
   */
  const agentRemoteCommands = useMemo(
    () =>
      supportsRemoteHosts(contractRealm(platform.realm))
        ? createAgentRemoteCommands({ invoke: defaultInvoke })
        : null,
    [platform.realm]
  );
  const createAccountSecretValues =
    ports.createAccountSecretKeyValueStore ?? createIndexedDbAccountSecretKeyValueStore;
  const checkAdmissions =
    ports.checkAdmissions ??
    (ports.checkAdmission
      ? (options: Parameters<typeof checkRelayAdmissions>[0]) =>
          ports.checkAdmission!({
            ...options,
            httpBase: options.relayTargets[0]?.httpUrl ?? "/relay"
          })
      : checkRelayAdmissions);
  const passSource = useMemo(
    () =>
      ports.passSource ??
      (DEV
        ? createDevPassSource({
            rawJson: import.meta.env.VITE_RELAY_DEV_PASS_JSON
          })
        : createHttpPassSource({ url: import.meta.env.VITE_RELAY_PASS_URL })),
    [ports.passSource]
  );
  // The native webview is not same-origin with the deployed services, so a
  // relative `/envelope` would resolve against `tauri://localhost`. Resolve at
  // composition time; the module-level constants stay relative on the web.
  const nativeWebview = isNativeWebview();
  // A certificate is presented in the relay URL always; a realm without a
  // cookie session uses the native adapter. The test renderer has no window and
  // no adapter, so it stays on the uncertified URLs it already asserts.
  const deviceCertPort = useMemo(
    () =>
      ports.deviceCert ??
      (nativeWebview || typeof window === "undefined" ? null : createWebDeviceCertClient()),
    [nativeWebview, ports.deviceCert]
  );
  const devicesPort = useMemo(
    () =>
      ports.devices ??
      (nativeWebview || typeof window === "undefined" ? null : createWebDevicesClient()),
    [nativeWebview, ports.devices]
  );
  const storePlatform = useMemo<"android" | "ios" | null>(
    () => (platform.realm === "android" ? "android" : platform.realm === "ios" ? "ios" : null),
    [platform.realm]
  );
  const billingPort = useMemo(
    () =>
      resolveBillingPort({
        supplied: ports.billing,
        storePlatform,
        realm: platform.realm,
        nativeWebview,
        hasWindow: typeof window !== "undefined"
      }),
    [nativeWebview, platform.realm, ports.billing, storePlatform]
  );
  const feedbackPort = useMemo(
    () =>
      resolveFeedbackPort({
        supplied: ports.feedback,
        realm: platform.realm,
        nativeWebview,
        hasWindow: typeof window !== "undefined"
      }),
    [nativeWebview, platform.realm, ports.feedback]
  );
  // The native realm has no cookie session, so it cannot use `devicesPort`.
  // Rust holds the session token; the webview builds and signs the body. Which
  // one the poll uses is decided by the realm below, not by port presence, so
  // supplying both cannot make one override the other.
  const deviceStatusPort = useMemo(() => ports.deviceStatus ?? null, [ports.deviceStatus]);
  const envelopeUrls = useMemo(
    () => resolveServiceUrls(ports.envelopeUrls ?? M1_ENVELOPE_URLS, APP_ORIGIN, nativeWebview),
    [nativeWebview, ports.envelopeUrls]
  );
  const envelopeClient = useMemo(
    () => ports.envelopeClient ?? createEnvelopeClient({ urls: envelopeUrls }),
    [ports.envelopeClient, envelopeUrls]
  );
  const envelopeConfigError =
    ports.envelopeClient === undefined && ports.envelopeUrls === undefined
      ? M1_ENVELOPE_CONFIG_ERROR
      : null;
  const newAccountSecret = useMemo(
    () => ports.generateAccountSecret ?? (() => generateAccountSecret()),
    [ports.generateAccountSecret]
  );
  const newRecoveryKey = useMemo(
    () => ports.generateRecoveryKey ?? (() => generateRecoveryKey()),
    [ports.generateRecoveryKey]
  );
  const acquireRuntime = ports.acquireRuntime ?? acquireM1EvoluRuntime;
  const disposeWorkspace = ports.disposeWorkspace ?? disposeM1WorkspaceForUser;
  const disposeRuntime = ports.disposeRuntime ?? disposeM1EvoluRuntime;
  const deleteEvoluDatabase = ports.deleteEvoluDatabase ?? deleteM1EvoluDatabase;
  const offlineSession = useMemo(
    () => ports.offlineSession ?? defaultOfflineSessionStore(),
    [ports.offlineSession]
  );
  const configuredRelayTargets = useMemo(
    () => ports.relayTargets ?? M1_RELAY_TARGETS,
    [ports.relayTargets]
  );
  // The relay WebSocket is absolute in production; the HTTP sidecar is the
  // relative `/relay` path and needs the app origin in the native webview.
  const relayTargets = useMemo(
    () => resolveRelayTargets(configuredRelayTargets, APP_ORIGIN, nativeWebview),
    [configuredRelayTargets, nativeWebview]
  );
  const relayWsUrls = useMemo(
    () =>
      ports.relayWsUrls ??
      (ports.relayWsUrl !== undefined
        ? [ports.relayWsUrl]
        : relayTargets.map((target) => target.wsUrl)),
    [ports.relayWsUrl, ports.relayWsUrls, relayTargets]
  );
  // Stable identity so the runtime effect does not re-open the database every
  // render when the caller supplies no port.
  const relayReady = useMemo(
    () => ports.relayReady ?? (() => m1RelaysReady(relayTargets)),
    [ports.relayReady, relayTargets]
  );
  const relayConfigError =
    ports.relayConfigError !== undefined ? ports.relayConfigError : M1_RELAY_CONFIG_ERROR;
  const admissionRetryMs = ports.admissionRetryMs ?? 15_000;
  const reportRetryMs = ports.reportRetryMs ?? REPORT_RETRY_BASE_MS;
  const certRefreshSkewMs = ports.certRefreshSkewMs;
  const linkClientFor = useMemo(
    () => ports.createLinkClient ?? ((baseUrl: string) => createLinkClient({ baseUrl })),
    [ports.createLinkClient]
  );
  const relayHttpBase = relayTargets[0]?.httpUrl ?? "";
  const linkClient = useMemo(() => linkClientFor(relayHttpBase), [linkClientFor, relayHttpBase]);

  const [authUserId, setAuthUserId] = useState<string | null>(null);
  const [authLiveSession, setAuthLiveSession] = useState(true);
  const authUserRef = useRef<string | null>(null);
  const authEpochRef = useRef(0);
  /**
   * Display-only signed-in address for the owner gate. It is read from the
   * session, never derived from the user id, and it is never written to a URL
   * or a log.
   */
  const [accountEmail, setAccountEmail] = useState<string | null>(null);
  const [storeState, setStoreState] = useState<StoreState>({ status: "idle" });
  const [ownerView, setOwnerView] = useState<OwnerView>({ status: "idle" });
  /** The ready view a removed-device relink returns to when it is abandoned. */
  const [relinkOrigin, setRelinkOrigin] = useState<Extract<OwnerView, { status: "ready" }> | null>(
    null
  );
  /** The identity clear a relink started; cancel waits for it before restoring. */
  const relinkClearRef = useRef<Promise<boolean> | null>(null);
  const [admission, setAdmission] = useState<AdmissionState>({ status: "idle" });
  const [admissionAttempt, setAdmissionAttempt] = useState(0);
  /**
   * A user-confirmed reset awaiting admission of the new owner. It lives in a
   * ref, not state: changing it must not re-trigger admission, and the once-only
   * replace must not be followed by an immediate register pass.
   */
  const replaceIntentRef = useRef<ReplaceIntent | null>(null);
  const [runtime, setRuntime] = useState<M1EvoluRuntime | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [removedDevice, setRemovedDevice] = useState<{ revokedAt: string | null } | null>(null);
  const [statusPollKey, setStatusPollKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [addDeviceOpen, setAddDeviceOpen] = useState(false);
  const [syncDialogOpen, setSyncDialogOpen] = useState(false);
  const [workspaceReset, setWorkspaceReset] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetClearError, setResetClearError] = useState<string | null>(null);
  const [resetClearing, setResetClearing] = useState(false);
  const [reportAttempt, setReportAttempt] = useState(0);
  const reportAttemptedRef = useRef<string | null>(null);
  const reportInFlightRef = useRef<string | null>(null);
  const reportFailuresRef = useRef(0);
  const resetDialogReturnFocusRef = useRef<HTMLElement | null>(null);
  const [joinResetOpen, setJoinResetOpen] = useState(false);
  const [joinResetBusy, setJoinResetBusy] = useState(false);
  const [joinResetError, setJoinResetError] = useState<string | null>(null);
  const joinResetReturnFocusRef = useRef<HTMLElement | null>(null);
  const [autoCreateAttempt, setAutoCreateAttempt] = useState(0);
  const autoCreateRef = useRef<string | null>(null);
  const afterResetCreateRef = useRef<string | null>(null);
  const accessResetDoneRef = useRef<string | null>(null);
  const enterWorkspaceReset = useCallback(() => {
    setWorkspaceReset(true);
    setAdmission({ status: "idle" });
  }, []);
  // Back closes the add-device screen; it is a full surface, not a route.
  useBackDismiss(addDeviceOpen, () => setAddDeviceOpen(false));
  useBackDismiss(syncDialogOpen, () => setSyncDialogOpen(false));
  const addDeviceReturnFocusRef = useRef<HTMLElement | null>(null);
  const syncDialogReturnFocusRef = useRef<HTMLElement | null>(null);
  const ownerUserId = ownerView.status === "idle" ? null : ownerView.userId;

  const requestAutoCreate = useCallback((userId: string) => {
    autoCreateRef.current = userId;
    setOwnerView({ status: "onboarding", userId, mode: "create" });
    setAutoCreateAttempt((attempt) => attempt + 1);
  }, []);
  // One-workspace pre-onboarding check: ask the backend what state this account
  // is in before rendering a create or join screen. Only runs when a workspace
  // access port exists (web, cookie session); native/test fall back to the
  // legacy flow.
  const refreshWorkspace = useCallback(
    async (runUserId: string, options: { autoCreate?: boolean } = {}) => {
      const access = ports.workspaceAccess;
      if (access === undefined) return;
      const epoch = authEpochRef.current;
      const fence = () => authEpochRef.current === epoch && authUserRef.current === runUserId;
      setOwnerView({ status: "workspace-checking", userId: runUserId });
      let result: WorkspaceStateResult | null = null;
      try {
        result = await access.getState();
      } catch {
        result = null;
      }
      if (!fence()) return;
      if (result === null) {
        setOwnerView({ status: "workspace-check-error", userId: runUserId });
        return;
      }
      const enterCreate = () => {
        if (options.autoCreate === false) {
          // A failed create that re-checks and still sees no workspace must not
          // loop: land on the create error surface and wait for a retry.
          setActionError("Couldn't create your account. Try again.");
          setOwnerView({ status: "onboarding", userId: runUserId, mode: "create" });
          return;
        }
        requestAutoCreate(runUserId);
      };
      if (result.kind === "error") {
        const code = result.error.code;
        // `scope_deleted` / `workspace_reset` mean the old workspace is gone:
        // drop straight to create instead of showing a misleading check error.
        if (code === "scope_deleted" || code === "workspace_reset") {
          enterCreate();
          return;
        }
        setOwnerView({
          status: "workspace-check-error",
          userId: runUserId,
          expired: code === "expired"
        });
        return;
      }
      const state = result.state;
      if (state.kind === "none") {
        enterCreate();
      } else if (state.kind === "exists") {
        setOwnerView({
          status: "onboarding",
          userId: runUserId,
          mode: "join",
          devices: state.devices
        });
      } else if (state.kind === "setup_incomplete") {
        setOwnerView({
          status: "workspace-setup-incomplete",
          userId: runUserId,
          hasLocalPending: false
        });
      } else {
        setOwnerView({
          status: "workspace-resetting",
          userId: runUserId,
          retryable: state.retryable
        });
      }
    },
    [ports.workspaceAccess, requestAutoCreate]
  );
  const callAccessReset = useCallback(async (): Promise<WorkspaceAccessError | null> => {
    const access = ports.workspaceAccess;
    if (access === undefined) return null;
    try {
      const result = await access.reset();
      return result.kind === "ok" ? null : result.error;
    } catch {
      return new WorkspaceAccessError("unavailable", "Cottage's service could not be reached.");
    }
  }, [ports.workspaceAccess]);
  const startAutoCreate = useCallback(
    (userId: string) => {
      afterResetCreateRef.current = userId;
      requestAutoCreate(userId);
    },
    [requestAutoCreate]
  );
  // Linking runs through the relay, so hiding the action when the relay is not
  // admitted or configured is better than opening a screen that can only say
  // "both devices need to be online".
  const addDeviceReady =
    !workspaceReset &&
    authUserId !== null &&
    authLiveSession &&
    ownerView.status === "ready" &&
    ownerView.userId === authUserId &&
    admission.status === "admitted" &&
    relayConfigError === null &&
    relayReady();
  // A replacement is only meaningful when the relay is configured and this is
  // not a linked install: a linked device may hold an older Account Secret and
  // must relink instead of replacing the owner registered elsewhere.
  const syncRegistrationReady =
    !workspaceReset &&
    authUserId !== null &&
    authLiveSession &&
    ownerView.status === "ready" &&
    ownerView.userId === authUserId &&
    ownerView.linked !== true &&
    removedDevice === null &&
    relayConfigError === null &&
    relayReady();
  const replaceRequired =
    (admission.status === "blocked" && admission.reason === "replace-required") ||
    (admission.status === "admitted" &&
      admission.blockedRelays?.some((entry) => entry.reason === "replace-required") === true);

  const readyOwnerId =
    ownerView.status === "ready" && ownerView.userId === authUserId ? ownerView.appOwner.id : null;
  const activeRuntime =
    runtime !== null && readyOwnerId !== null && runtime.evolu.appOwner.id === readyOwnerId
      ? runtime
      : null;

  const deviceTools = useMemo(() => deviceToolsForAgent(agentRealm), [agentRealm]);
  const [deviceToolsRegistered, setDeviceToolsRegistered] = useState(false);
  // A remote controller sends no manifest; the phone registers the manifest
  // its webview owns so host-started sessions get the same device tools.
  // Registration retries until it lands, and control stays off the chat while
  // it is pending so no host start can win the race without the manifest.
  useEffect(() => {
    if (agentCommands === null || deviceTools === undefined) return;
    let alive = true;
    let retry: ReturnType<typeof setTimeout> | null = null;
    setDeviceToolsRegistered(false);
    const register = async () => {
      try {
        if (agentCommands.setDeviceTools === undefined) {
          throw new Error("Device tool registration is unavailable.");
        }
        await agentCommands.setDeviceTools(deviceTools);
        if (alive) setDeviceToolsRegistered(true);
      } catch {
        if (alive) {
          retry = setTimeout(() => {
            retry = null;
            void register();
          }, 1_000);
        }
      }
    };
    void register();
    return () => {
      alive = false;
      if (retry !== null) clearTimeout(retry);
    };
  }, [agentCommands, deviceTools]);

  /**
   * The native agent, handed to the chat only when both the commands and the
   * store exist. Without Evolu there is nowhere to read tool cards from, so the
   * chat keeps the ordinary path instead of showing a trace that cannot load.
   * A phone also hands over the tools it can reach; the desk passes none.
   */
  const agent = useMemo<M1ChatAgent | null>(() => {
    if (agentCommands === null || activeRuntime === null || agentRealm === null) return null;
    return {
      commands: agentCommands,
      realm: agentRealm,
      deviceTools,
      evolu: activeRuntime.evolu,
      ...(agentRemoteCommands === null ? {} : { remote: agentRemoteCommands })
    };
  }, [activeRuntime, agentCommands, agentRealm, agentRemoteCommands, deviceTools]);

  /**
   * The project folder controls. A folder path is a device fact, so these are
   * built only on the desktop shell: the browser has no chooser and no agent
   * workspace, and a phone has neither the dialog nor the opener permission.
   * Null hides the folder section instead of offering an action that cannot
   * run.
   */
  // The host opens the native dialog and approves its canonical result for the
  // life of this process. Approvals are not persisted, so a saved project
  // folder must be chosen again through this picker after the app restarts.
  const folderPicker = useMemo<FolderPickerPort | null>(
    () => (platform.realm === "desktop" ? createWorkspaceFolderPicker(defaultInvoke) : null),
    [platform]
  );
  const workspacePort = useMemo<WorkspacePort | null>(
    () => (platform.realm === "desktop" ? createNativeWorkspacePort(defaultInvoke) : null),
    [platform]
  );
  const workspaceOpen = useMemo<WorkspaceOpenPort | null>(
    () => resolveWorkspaceOpen(platform.realm, defaultInvoke),
    [platform]
  );

  // In-memory only: the Tinfoil prompt-cache namespace follows the ready owner
  // and is cleared by sign-out or an account switch. The user id travels with
  // the secret so the chat cannot pair it with a different signed-in account.
  const cacheSecret = useMemo(
    () =>
      readyOwnerId !== null && ownerView.status === "ready"
        ? { userId: ownerView.userId, secret: deriveTinfoilCacheSecret(ownerView.accountSecret) }
        : undefined,
    [ownerView, readyOwnerId]
  );

  /**
   * Deletes the owner's local Evolu database through the live runtime's
   * coordinated path, then disposes that runtime. The stored record is checked
   * again immediately before deletion, so a tab that replaced the owner since
   * the view was built aborts instead of deleting the new owner's database.
   */
  const deleteOwnerLocalDatabase = useCallback(
    async (
      appOwner: AppOwner,
      expectedAccountSecret: Uint8Array
    ): Promise<"deleted" | "mismatch" | "held" | "failed"> => {
      try {
        if (storeState.status !== "ready") return "failed";
        const existing = await storeState.store.load();
        if (existing === null || existing.accountSecret !== toBase64Url(expectedAccountSecret)) {
          return "mismatch";
        }
      } catch {
        return "failed";
      }

      try {
        const result = await deleteEvoluDatabase(appOwner);
        if (!result.ok) return result.reason === "held" ? "held" : "failed";
        await disposeRuntime(appOwner);
        return "deleted";
      } catch {
        return "failed";
      }
    },
    [deleteEvoluDatabase, disposeRuntime, storeState]
  );

  const historyState = useEvoluHistory(activeRuntime?.repository ?? null);
  // Load and subscribe to the encrypted memory repository as soon as a runtime
  // is active, so chat retrieval and extraction see stored memories before
  // Settings is ever opened. A memory load failure never blocks chat history.
  const memoryState = useEvoluMemory(activeRuntime?.memoryRepository ?? null);
  const syncStatus = useOwnerSyncStatus(activeRuntime?.deps ?? null, activeRuntime);
  const admissionLink = useMemo<M1AdmissionLink>(() => {
    switch (admission.status) {
      case "admitted": {
        // Only the label and the fixed reason cross into UI copy. The raw
        // control-plane message stays in the result for diagnostics.
        const blocked = admission.blockedRelays?.map((entry) => ({
          label: entry.label,
          reason: entry.reason
        }));
        return blocked === undefined || blocked.length === 0
          ? { status: "admitted" }
          : { status: "admitted", blocked };
      }
      case "blocked":
        return { status: "blocked", reason: admission.reason };
      case "retryable":
        return { status: "retryable" };
      case "error":
        return relayConfigError !== null || !relayReady()
          ? { status: "blocked", reason: "public-lookup-unconfigured" }
          : { status: "error" };
      default:
        return { status: "checking" };
    }
  }, [admission, relayConfigError, relayReady]);
  const connectivity = useM1Connectivity(activeRuntime?.deps ?? null, activeRuntime, {
    admission: admissionLink
  });
  const connectivityLine = m1ConnectivityStatusLine(connectivity);
  // The composer notice (or the linked banner) carries the retry for a
  // workspace that is not admitted yet. An admitted workspace whose transport
  // is stalled retries itself inside Evolu and has no second retry surface.
  const syncNeedsRetry =
    admission.status === "checking" ||
    admission.status === "retryable" ||
    admission.status === "error" ||
    admission.status === "blocked";
  const retrySync = useCallback(() => {
    if (workspaceReset) return;
    // Retry is a plain re-check with the current purpose. It never arms a
    // replace: replacing an account's relay registration is destructive and
    // needs the explicit action below.
    if (
      activeRuntime !== null &&
      readyOwnerId !== null &&
      admission.status === "admitted" &&
      typeof activeRuntime.evolu.requestSync === "function"
    ) {
      activeRuntime.evolu.requestSync(readyOwnerId);
    }
    setAdmissionAttempt((attempt) => attempt + 1);
  }, [activeRuntime, admission.status, readyOwnerId, workspaceReset]);

  /**
   * The explicit destructive confirmation behind a `replace-required`
   * admission. It replaces this account's relay registration with this device's
   * key. Only this callback arms the replace intent.
   */
  const replaceRelayRegistration = useCallback(() => {
    const userId = authUserId;
    if (userId === null) return;
    const intent: ReplaceIntent = { userId, previousOwnerId: null };
    writeReplaceIntent(intent);
    replaceIntentRef.current = intent;
    setAdmission((current) => (current.status === "admitted" ? current : { status: "checking" }));
    setAdmissionAttempt((attempt) => attempt + 1);
  }, [authUserId]);
  // Registration is a security side effect, not a visible panel. Device
  // notices link to the Devices destination for management.
  const ownerAccountSecret = ownerView.status === "ready" ? ownerView.accountSecret : null;
  // Raw machine id stays in memory only; the synced row receives the opaque
  // account-scoped derivation.
  const { deviceLabelVersion, deviceIdentity } = useDeviceNativeIdentity({
    realm: platform.realm,
    desktopType: platform.realm === "desktop" ? getPlatformType() : null,
    accountSecret: ownerAccountSecret
  });
  const device = useDeviceCredentials({
    // A removed device must not mint or append a new credential while its view
    // is only being used to reach local history.
    evolu: removedDevice === null && !workspaceReset ? (activeRuntime?.evolu ?? null) : null,
    authUserId,
    accountSecret: ownerAccountSecret,
    createStore: createAccountSecretValues,
    replaceInvalidDeviceKey: ownerView.status === "ready" ? ownerView.linked : false,
    refreshLabelVersion: deviceLabelVersion,
    identity: deviceIdentity
  });

  /** Fresh control JWT source; the token itself is resolved only when needed. */
  const controlTokenProvider = useCallback((): Promise<string> => {
    const mint = sessionPort.mintControlToken;
    if (typeof mint !== "function") {
      return Promise.reject(new Error("Control token is unavailable."));
    }
    return mint.call(sessionPort);
  }, [sessionPort]);
  const hasControlToken = typeof sessionPort.mintControlToken === "function";
  const controlRelayUrl =
    ports.controlRelayUrl !== undefined
      ? ports.controlRelayUrl === null || ports.controlRelayUrl.trim() === ""
        ? null
        : resolveControlRelayUrl({
            appOrigin: APP_ORIGIN,
            native: nativeWebview,
            override: ports.controlRelayUrl.trim(),
            locationOrigin: typeof window === "undefined" ? null : (window.location?.origin ?? null)
          })
      : resolveControlRelayUrl({
          appOrigin: APP_ORIGIN,
          native: nativeWebview,
          override: import.meta.env.VITE_CONTROL_URL,
          locationOrigin: typeof window === "undefined" ? null : (window.location?.origin ?? null)
        });
  const controlReady =
    !workspaceReset &&
    authUserId !== null &&
    authLiveSession &&
    ownerView.status === "ready" &&
    ownerView.userId === authUserId &&
    readyOwnerId !== null &&
    activeRuntime !== null &&
    activeRuntime.evolu.appOwner.id === readyOwnerId &&
    removedDevice === null &&
    device.status === "ready" &&
    device.userId === authUserId &&
    typeof device.localDeviceId === "string" &&
    device.localDeviceId.trim() !== "" &&
    controlRelayUrl !== null &&
    hasControlToken;
  const controlPort = useMemo<ControlPort | null>(() => {
    if (
      !controlReady ||
      authUserId === null ||
      device.localDeviceId === null ||
      controlRelayUrl === null
    ) {
      return null;
    }
    if (nativeWebview) return createNativeControlPort(ports.nativeControlBridge);
    const options: WebControlPortOptions = {
      userId: authUserId,
      deviceId: device.localDeviceId,
      relayUrl: controlRelayUrl,
      token: controlTokenProvider,
      valueStore: ports.controlIdentityStore ?? createWebControlIdentityStore()
    };
    return (ports.createWebControlPort ?? createWebControlPort)(options);
  }, [
    authUserId,
    controlReady,
    controlRelayUrl,
    controlTokenProvider,
    device.localDeviceId,
    nativeWebview,
    ports.controlIdentityStore,
    ports.createWebControlPort,
    ports.nativeControlBridge
  ]);
  const control = useMemo<M1ChatControl | null>(() => {
    if (
      !controlReady ||
      controlPort === null ||
      authUserId === null ||
      activeRuntime === null ||
      device.localDeviceId === null ||
      controlRelayUrl === null
    ) {
      return null;
    }
    return {
      port: controlPort,
      evolu: activeRuntime.evolu,
      localDeviceId: device.localDeviceId,
      userId: authUserId,
      relayUrl: controlRelayUrl,
      token: controlTokenProvider,
      proxyUrl: M1_PROXY_URL,
      isWeb: !nativeWebview
    };
  }, [
    activeRuntime,
    authUserId,
    controlPort,
    controlReady,
    controlRelayUrl,
    controlTokenProvider,
    device.localDeviceId,
    nativeWebview
  ]);
  const controlForChat = deviceTools === undefined || deviceToolsRegistered ? control : null;
  useEffect(() => {
    if (controlPort === null) return;
    return () => {
      void controlPort.disconnect().catch(() => {});
      controlPort.dispose?.();
    };
  }, [controlPort]);

  // Mobile push registration and deep-link routing. Desktop and web never
  // create a service unless a test injects ports; the native bridge reports
  // unsupported/unavailable until platform APNs/FCM plumbing is built, and the
  // service treats that as a no-op.
  const pushPorts = ports.push;
  const pushDeviceIdRef = useRef<string | null>(null);
  pushDeviceIdRef.current = device.localDeviceId ?? null;
  const pushServiceRef = useRef<PushRegistrationService | null>(null);
  const pushControllerRef = useRef<PushShellController | null>(null);
  useEffect(() => {
    const mobile = platform.realm === "ios" || platform.realm === "android";
    if (!mobile && pushPorts === undefined) return;
    const bridge =
      pushPorts?.bridge ??
      (mobile ? createDefaultTauriPushBridge() : createUnsupportedPushBridge());
    const appFocus = pushPorts?.appFocus ?? (mobile ? tauriAppFocusSource() : undefined);
    const service = createPushRegistrationService({
      realm: platform.realm,
      pushTokenUrl: resolvePushTokenUrl({
        configuredOrigin: pushPorts?.pushOrigin ?? configuredPushUrl(),
        appOrigin: APP_ORIGIN,
        native: platform.realm !== "web"
      }),
      tokenProvider:
        pushPorts?.tokenProvider ??
        ((force = false) => getToken(() => sessionPort.mintToken(), force)),
      bridge,
      store: pushPorts?.store ?? createLocalPushStore(),
      ...(pushPorts?.fetch === undefined ? {} : { fetch: pushPorts.fetch }),
      ...(appFocus === undefined ? {} : { appFocus }),
      getDeviceId: () => pushDeviceIdRef.current,
      openConversation:
        pushPorts?.openConversation ??
        ((conversationId) => {
          requestConversationOpener(conversationId);
          return true;
        }),
      ...(pushPorts?.onInAppNotification === undefined
        ? {}
        : { onInAppNotification: pushPorts.onInAppNotification })
    });
    const controller = new PushShellController(service);
    pushServiceRef.current = service;
    pushControllerRef.current = controller;
    void controller.start().catch(() => {});
    return () => {
      controller.stop();
      if (pushControllerRef.current === controller) pushControllerRef.current = null;
      if (pushServiceRef.current === service) pushServiceRef.current = null;
    };
  }, [platform.realm, pushPorts, sessionPort]);

  useEffect(() => {
    const controller = pushControllerRef.current;
    if (controller === null) return;
    void controller.update({
      authUserId,
      removed: removedDevice !== null,
      deviceId: device.localDeviceId ?? null
    });
  }, [authUserId, removedDevice, device.localDeviceId, platform.realm, pushPorts]);

  // Assistant text and tool cards from the Rust agent, mirrored into the same
  // history. User turns keep coming from the chat send path; the bridge drops
  // them. The channels exist in every native shell, so web is the only realm
  // with no subscription; the hook is a no-op until the runtime and device id
  // are both ready.
  useAgentHistory({
    evolu: removedDevice === null ? (activeRuntime?.evolu ?? null) : null,
    deviceId: device.localDeviceId,
    native: platform.realm !== "web"
  });

  // Resolve the device certificate before the runtime dials a relay. The
  // cached certificate makes this a local read; a mint needs one auth-service
  // request per open, not per render or on a timer.
  const certRelayWsUrls = useMemo(
    () =>
      relayWsUrls.length > 0 && relayReady() && relayConfigError === null
        ? relayWsUrls
        : NO_RELAY_URLS,
    [relayConfigError, relayReady, relayWsUrls]
  );
  // A new owner's relay registration runs after the shell opens. While that
  // admission is still in flight, an owner-not-registered certificate refusal
  // can race registration instead of meaning this install is unlinked.
  const ownerRegistrationPending =
    admission.status === "idle" ||
    admission.status === "checking" ||
    admission.status === "retryable" ||
    (admission.status === "admitted" && (admission.pendingRelays?.length ?? 0) > 0);
  const deviceCert = useDeviceCert({
    userId: ownerView.status === "ready" ? ownerView.userId : null,
    ownerId: readyOwnerId,
    accountSecret: ownerView.status === "ready" ? ownerView.accountSecret : null,
    // A removed device has no transport and must not mint a new certificate
    // while the reader is only reaching local history from the removed screen.
    relayWsUrls: removedDevice === null ? certRelayWsUrls : NO_RELAY_URLS,
    createValues: createAccountSecretValues,
    port: deviceCertPort,
    replaceInvalidDeviceKey: ownerView.status === "ready" ? ownerView.linked : false,
    ownerRegistrationPending,
    ...(certRefreshSkewMs === undefined ? {} : { refreshSkewMs: certRefreshSkewMs })
  });
  // A state resolved for another owner is not usable here. It can only be
  // visible for the render before the hook effect resets, and dialing the old
  // owner's certificate would bind the new owner to the wrong device record.
  const runtimeRelayUrls =
    deviceCertPort === null
      ? relayWsUrls
      : deviceCert.ownerId === readyOwnerId
        ? deviceCert.relayUrls
        : null;

  // A certificate refusal is the first revoked signal: the runtime has already
  // been given no transport, so this only changes what the shell renders. A
  // refused refresh reports through `lastRefreshError` when the mint completed.
  const certError = deviceCert.error ?? deviceCert.lastRefreshError;
  useEffect(() => {
    if (
      readyOwnerId !== null &&
      deviceCert.ownerId === readyOwnerId &&
      certError?.code === "device_revoked"
    ) {
      setRemovedDevice((current) => current ?? { revokedAt: null });
    }
  }, [certError, deviceCert.ownerId, readyOwnerId]);

  // A relay socket that closes cannot say why: a revoked device and a dropped
  // network look the same from the browser. Poll the device-key status route on
  // a failed path and when the page becomes visible again; the route answers
  // without a session, so a device whose sessions were deleted can still learn
  // that it was removed. This runs while a certificate is held and after one is
  // withheld: the status route needs no certificate, and it is how a device
  // that cannot mint still finds out it was removed.
  const relayFailed = connectivity.status === "degraded" || connectivity.status === "offline";
  const relayFailedRef = useRef(false);
  // A close cannot say 401 from a dropped network, so a failed path also asks
  // for a fresh certificate. Throttled inside the hook, per owner; the status
  // poll below is independent of the certificate, so a revoked device learns
  // that from either route.
  useRelayCertRecovery({
    relayFailed,
    identityKey: readyOwnerId ?? "",
    refresh: deviceCert.refresh
  });
  useEffect(() => {
    if (relayFailed && !relayFailedRef.current) setStatusPollKey((key) => key + 1);
    relayFailedRef.current = relayFailed;
  }, [relayFailed]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") setStatusPollKey((key) => key + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (ownerView.status !== "ready" || readyOwnerId === null) return;
    // The realm owns the status route, so a port supplied for the other realm is
    // never consulted. The web polls the cookie-authenticated `devices` port;
    // the native shell forwards its own because Rust holds the session.
    const statusSource: DeviceStatusSource | null = nativeWebview
      ? deviceStatusPort === null
        ? null
        : { realm: "native", port: deviceStatusPort }
      : devicesPort === null
        ? null
        : { realm: "web", port: devicesPort };
    if (statusSource === null) return;
    // A refresh keeps the last ready certificate live, so polling must continue
    // through `refreshing` instead of stopping until the new mint lands. A
    // withheld refusal (`error`) still polls: withholding transport is not the
    // same as being unreachable, and the route needs no certificate, so it is
    // how a device that cannot mint still learns it was removed.
    if (
      deviceCert.status !== "ready" &&
      deviceCert.status !== "refreshing" &&
      deviceCert.status !== "error"
    ) {
      return;
    }
    if (removedDevice !== null) return;

    const userId = ownerView.userId;
    const accountSecret = ownerView.accountSecret;
    let cancelled = false;

    void (async () => {
      let stored;
      try {
        stored = await loadStoredDeviceKey({
          userId,
          accountSecret,
          store: createAccountSecretValues()
        });
      } catch {
        return;
      }
      if (stored === null || cancelled) return;

      let devicePrivateKey: Uint8Array;
      try {
        devicePrivateKey = base64UrlDecode(stored.privateKey, 32);
      } catch {
        return;
      }

      const request = (timestamp: number) =>
        buildDeviceStatusRequest({
          ownerId: readyOwnerId,
          deviceId: stored.deviceId,
          devicePrivateKey,
          timestamp
        });

      // `400 clock_skew` carries the server's time; retry once, as the contract
      // requires, instead of treating a clock offset as a verdict. The web
      // client reports it as a result kind; the native adapter throws it as a
      // typed `DeviceCertError`, because Rust maps the body to a stable code.
      const pollNative = async (
        port: DeviceStatusPort,
        now: number
      ): Promise<DeviceStatusResponse | null> => {
        try {
          return await port.status(request(now));
        } catch (error) {
          if (
            error instanceof DeviceCertError &&
            error.code === "clock-skew" &&
            typeof error.serverTime === "number"
          ) {
            return await port.status(request(error.serverTime));
          }
          // A refusal from the forwarded route is the same verdict the
          // certificate effect reports: this device was removed.
          if (error instanceof DeviceCertError && error.code === "device_revoked") {
            return { revoked: true, revokedAt: null };
          }
          throw error;
        }
      };

      const pollWeb = async (
        port: DevicesPort,
        now: number
      ): Promise<DeviceStatusResponse | null> => {
        let result = await port.status(request(now));
        if (result.kind === "clock-skew") {
          result = await port.status(request(result.serverTime));
        }
        return result.kind === "ok"
          ? { revoked: result.revoked, revokedAt: result.revokedAt }
          : null;
      };

      let result: DeviceStatusResponse | null;
      try {
        const now = Math.floor(Date.now() / 1000);
        result =
          statusSource.realm === "native"
            ? await pollNative(statusSource.port, now)
            : await pollWeb(statusSource.port, now);
      } catch {
        return;
      }
      if (cancelled) return;
      if (result?.revoked === true) {
        setRemovedDevice({ revokedAt: result.revokedAt });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    createAccountSecretValues,
    deviceCert.status,
    deviceStatusPort,
    devicesPort,
    nativeWebview,
    ownerView,
    readyOwnerId,
    removedDevice,
    statusPollKey
  ]);

  // A new verified device reaches this install only through the synced device
  // query. The hook persists the new ids before it returns them, so the bar is
  // shown once and a reload does not repeat it. Reviewing opens the in-app
  // Devices destination, which every shell mounts.
  const deviceNotice =
    device.status === "ready" &&
    authUserId !== null &&
    device.userId === authUserId &&
    (device.newDevices.length > 0 || device.unverifiedDeviceIds.length > 0) ? (
      <DeviceLinkNotice
        newDevices={device.newDevices}
        unverifiedDeviceIds={device.unverifiedDeviceIds}
        unverifiedCount={device.unverifiedCount}
        onReviewDevices={openDevices}
      />
    ) : null;

  // The settings row lives inside M1Chat; the approving screen is owned here so
  // it always receives the Account Secret that belongs to the signed-in owner.
  // The row stays mounted behind the overlay, so it is also the focus target
  // when the screen closes.
  useEffect(() => {
    if (!addDeviceReady) {
      setAddDeviceOpen(false);
      return;
    }
    return registerAddDeviceOpener((returnFocus) => {
      addDeviceReturnFocusRef.current = returnFocus;
      setAddDeviceOpen(true);
    });
  }, [addDeviceReady]);

  // The replace-required notice opens this confirmation whenever a ready,
  // unlinked workspace can reach the relay, even while admission is paused:
  // that is exactly the state in which the action is needed.
  const openSyncDialog = useCallback((returnFocus: HTMLElement | null) => {
    syncDialogReturnFocusRef.current =
      returnFocus ??
      (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    setSyncDialogOpen(true);
  }, []);

  useEffect(() => {
    if (!syncRegistrationReady) {
      setSyncDialogOpen(false);
    }
  }, [syncRegistrationReady]);

  // Return focus after the confirmation unmounts, never while it is closing.
  useEffect(() => {
    if (syncDialogOpen) return;
    const target = syncDialogReturnFocusRef.current;
    syncDialogReturnFocusRef.current = null;
    target?.focus?.();
  }, [syncDialogOpen]);

  // Restore focus only after the overlay has unmounted, so its own focus
  // handling cannot steal the handoff.
  useEffect(() => {
    if (addDeviceOpen) return;
    const target = addDeviceReturnFocusRef.current;
    if (target === null) return;
    addDeviceReturnFocusRef.current = null;
    if (target.isConnected) target.focus();
  }, [addDeviceOpen]);

  const handleAuthChange = useCallback(
    (userId: string | null, liveSession: boolean) => {
      // The same account can move from a cached identity to a live session when
      // the network returns; that must update the session flag even though the
      // user id is unchanged.
      setAuthLiveSession(liveSession);
      if (authUserRef.current === userId) return;
      const previousUserId = authUserRef.current;
      authUserRef.current = userId;
      authEpochRef.current += 1;
      // A switch away from an existing account must never inherit its offline
      // identity. The first sign-in (null -> userId) does not clear, because
      // the ready effect writes this account's record and a clear racing that
      // write could leave the new session uncached.
      if (previousUserId !== null) void offlineSession.clear();
      // A different account must never keep the previous runtime/history in the
      // render tree while the scoped secret store loads.
      if (previousUserId !== null) {
        try {
          void clearDeviceCert(createAccountSecretValues(), previousUserId).catch(() => {});
        } catch {
          // Sign-out still disposes the runtime and clears the Account Secret.
        }
      }
      setRuntime(null);
      setRuntimeError(null);
      setRemovedDevice(null);
      setOwnerView(userId === null ? { status: "idle" } : { status: "loading", userId });
      setStoreState({ status: "idle" });
      setAdmission({ status: "idle" });
      setRecoveryOpen(false);
      setAddDeviceOpen(false);
      setWorkspaceReset(false);
      setResetConfirmOpen(false);
      setResetClearError(null);
      setResetClearing(false);
      setJoinResetOpen(false);
      setJoinResetBusy(false);
      setJoinResetError(null);
      autoCreateRef.current = null;
      afterResetCreateRef.current = null;
      accessResetDoneRef.current = null;
      reportAttemptedRef.current = null;
      reportInFlightRef.current = null;
      reportFailuresRef.current = 0;
      setAuthUserId(userId);
    },
    [createAccountSecretValues, offlineSession]
  );

  // The account address is rendered once, by the sidebar footer, from the auth
  // state machine in `useM1Auth`.
  //
  // The owner gate is the one surface that needs it independently: it is
  // rendered instead of the shell, and it asks the user to create a workspace.
  // A session whose user id does not match the signed-in account is ignored, so
  // a late or replayed read can never label the gate with another account.
  useEffect(() => {
    setAccountEmail(null);
    if (authUserId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const session = await sessionPort.getSession();
        if (cancelled || session === null || session.userId !== authUserId) return;
        setAccountEmail(session.email ?? null);
      } catch {
        // Display-only: an unreadable session leaves the gate as it was.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authUserId, sessionPort]);

  useEffect(() => {
    setOwnerView(
      authUserId === null ? { status: "idle" } : { status: "loading", userId: authUserId }
    );
    setStoreState({ status: "idle" });
    setAdmission({ status: "idle" });
    setRuntime(null);
    setRuntimeError(null);
    setRemovedDevice(null);
    setActionError(null);
    setBusy(false);
    setRecoveryOpen(false);
    setAddDeviceOpen(false);
    setWorkspaceReset(false);
    setResetConfirmOpen(false);
    setResetClearError(null);
    setResetClearing(false);
    setJoinResetOpen(false);
    setJoinResetBusy(false);
    setJoinResetError(null);
    autoCreateRef.current = null;
    afterResetCreateRef.current = null;
    accessResetDoneRef.current = null;
    reportAttemptedRef.current = null;
    reportInFlightRef.current = null;
    reportFailuresRef.current = 0;

    if (authUserId === null) return;

    const effectUserId = authUserId;
    const effectEpoch = authEpochRef.current;
    const isCurrent = () =>
      authEpochRef.current === effectEpoch && authUserRef.current === effectUserId;
    let cancelled = false;
    (async () => {
      let store: AccountSecretStore | null = null;
      try {
        store = createAccountSecretStore(createAccountSecretValues(), effectUserId);
        const record = await store.load();
        if (cancelled || !isCurrent()) return;
        setStoreState({ status: "ready", userId: effectUserId, store });
        if (
          ports.workspaceAccess !== undefined &&
          record !== null &&
          record.setupPending === true
        ) {
          setOwnerView({
            status: "workspace-setup-incomplete",
            userId: effectUserId,
            hasLocalPending: true
          });
          return;
        }
        if (record === null) {
          // A pre-release local mnemonic still gets its own reset surface, even
          // with workspace access: reset through the API and fail closed when
          // the backend refuses legacy workspaces.
          if (await store.hasLegacyMnemonic()) {
            if (cancelled || !isCurrent()) return;
            setOwnerView({ status: "legacy", userId: effectUserId });
            return;
          }
          if (cancelled || !isCurrent()) return;
          // One-workspace onboarding: when no usable local secret exists (or a
          // create is mid-flight), ask the backend before rendering a gate.
          if (ports.workspaceAccess !== undefined) {
            void refreshWorkspace(effectUserId);
            return;
          }
          setOwnerView({ status: "onboarding", userId: effectUserId });
          return;
        }
        // A rotation that could not confirm the old envelope was removed left
        // its retired locator on the record. The local record already points at
        // the new key, so finish the DELETE in the background and never block
        // opening the workspace on it. A failure leaves the marker for the next
        // start.
        if (record.retiredLocator !== undefined && record.retiredLocator !== null) {
          void resumeRecoveryKeyRotationInvalidation({ store, envelopeClient }).catch(() => {});
        }
        const accountSecret = decodeStoredSecret(record);
        const appOwner = createM1Owner(accountSecret);
        rememberM1WorkspaceOwner(effectUserId, appOwner.id);
        if (record.acknowledgedAt === null) {
          setOwnerView({
            status: "needs-confirmation",
            userId: effectUserId,
            appOwner,
            accountSecret,
            record
          });
          return;
        }
        clearLegacyTranscript(effectUserId);
        setOwnerView({
          status: "ready",
          userId: effectUserId,
          appOwner,
          accountSecret,
          warning: null,
          linked: record.locator === null
        });
      } catch (error) {
        if (cancelled || !isCurrent()) return;
        if (
          store !== null &&
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { readonly code?: unknown }).code === "corrupt"
        ) {
          setStoreState({ status: "ready", userId: effectUserId, store });
          setOwnerView({
            status: "corrupt",
            userId: effectUserId,
            message: "Cottage can't unlock this device. Start over to set it up again."
          });
          return;
        }
        setStoreState({
          status: "error",
          userId: effectUserId,
          message: "Cottage can't save your key in this browser."
        });
        setOwnerView({ status: "loading", userId: effectUserId });
      }
    })();

    return () => {
      cancelled = true;
      disposeWorkspace(effectUserId);
    };
  }, [
    authUserId,
    createAccountSecretValues,
    disposeWorkspace,
    envelopeClient,
    ports.workspaceAccess,
    refreshWorkspace
  ]);

  // The identity that opened an acknowledged workspace is the only one a cold
  // start with no network may restore. This lives on the ready state rather
  // than the initial load, so linking a device, restoring a recovery key, and
  // confirming a new key all cache the identity they just opened.
  useEffect(() => {
    if (ownerView.status !== "ready") return;
    void offlineSession.write(offlineSessionFor(ownerView.userId));
  }, [offlineSession, ownerView]);

  // The reset intent is per signed-in account and survives a reload, but only
  // for this tab session. It is held in a ref: the admission effect reads it
  // when the ready owner is produced, so no effect-ordering race can miss it
  // and no ref change can re-trigger admission on its own.
  useEffect(() => {
    replaceIntentRef.current = authUserId === null ? null : readReplaceIntent(authUserId);
  }, [authUserId]);

  useEffect(() => {
    if (ownerView.status !== "ready" || readyOwnerId === null || workspaceReset) {
      setAdmission((current) => (current.status === "idle" ? current : { status: "idle" }));
      return;
    }
    const effectUserId = authUserId;
    const effectEpoch = authEpochRef.current;
    const isCurrent = () =>
      authEpochRef.current === effectEpoch &&
      authUserRef.current === effectUserId &&
      ownerView.status === "ready" &&
      ownerView.userId === effectUserId;
    let cancelled = false;
    // Re-read from storage if the ref has not been populated yet (a cold start
    // that reaches the ready view before the auth effect runs). The intent
    // applies only to a new owner, never to the account it replaced.
    const held =
      replaceIntentRef.current ?? (effectUserId === null ? null : readReplaceIntent(effectUserId));
    if (held !== null && replaceIntentRef.current === null) replaceIntentRef.current = held;
    // One-workspace onboarding resets through the workspace API and never
    // replaces the relay registration via a legacy pass intent.
    const pendingReplace =
      ports.workspaceAccess === undefined &&
      held !== null &&
      held.userId === effectUserId &&
      replaceIntentApplies(held, ownerView.appOwner.id)
        ? held
        : null;
    if (!relayReady() || relayConfigError !== null) {
      setAdmission({
        status: "error",
        message: relayConfigError ?? "Device linking isn't set up in this version."
      });
      return;
    }
    setAdmission((current) => (current.status === "admitted" ? current : { status: "checking" }));
    void checkAdmissions({
      fetchImpl: (input, init) => fetch(input, init),
      relayTargets,
      appOwner: ownerView.appOwner,
      accountSecret: ownerView.accountSecret,
      passSource,
      passPurpose: pendingReplace === null ? "register" : "replace",
      devToken: m1DevRegisterToken(),
      dev: DEV
    }).then((result: AdmissionResult) => {
      if (!cancelled && isCurrent()) {
        if (
          (result.status === "blocked" && result.reason === "workspace-reset") ||
          (result.status === "admitted" &&
            result.blockedRelays?.some((entry) => entry.reason === "workspace-reset") === true)
        ) {
          enterWorkspaceReset();
          return;
        }
        if (result.status === "admitted" && pendingReplace !== null) {
          // The replace is done only when no relay is still pending or blocked.
          // Until then the intent stays armed so a retry of those relays uses
          // replace again instead of a refused register pass.
          const remaining =
            (result.pendingRelays?.length ?? 0) + (result.blockedRelays?.length ?? 0);
          if (remaining === 0) {
            clearReplaceIntent(pendingReplace.userId);
            replaceIntentRef.current = null;
          }
        }
        setAdmission((current) => {
          // Keep the last good admission through a transient 429, a pass-source
          // outage, or a refused refresh. The runtime is independent of
          // admission, so a transient result only changes the sync line.
          if (result.status === "retryable" && current.status === "admitted") {
            return current;
          }
          return result;
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    admissionAttempt,
    enterWorkspaceReset,
    ownerView.status,
    passSource,
    ports.workspaceAccess,
    readyOwnerId,
    relayTargets,
    workspaceReset
  ]);

  useEffect(() => {
    if (
      workspaceReset ||
      admission.status !== "admitted" ||
      admission.pendingRelays === undefined ||
      admission.pendingRelays.length === 0
    ) {
      return;
    }
    const timer = setTimeout(() => setAdmissionAttempt((attempt) => attempt + 1), 10_000);
    return () => clearTimeout(timer);
  }, [admission, workspaceReset]);

  // Relay admission details (owner hash, misconfiguration reasons, local pass
  // hints) are diagnostic only. Keep them out of product copy and surface them
  // in the development console instead.
  useEffect(() => {
    if (!DEV) return;
    const owner = ownerView.status === "ready" ? shortOwnerId(ownerView.appOwner.id) : null;
    // Raw control-plane text for a blocked relay is diagnostics only; the UI
    // renders the fixed safe reason instead.
    if (admission.status === "admitted") {
      if (admission.blockedRelays !== undefined && admission.blockedRelays.length > 0) {
        console.warn("[m1] relay admission partly blocked", {
          owner,
          blocked: admission.blockedRelays.map((entry) => ({
            label: entry.label,
            reason: entry.reason,
            message: entry.message
          }))
        });
      }
      return;
    }
    if (
      admission.status !== "blocked" &&
      admission.status !== "retryable" &&
      admission.status !== "error"
    ) {
      return;
    }
    const reason = admission.status === "error" ? undefined : admission.reason;
    const hint =
      admission.status === "blocked" && admission.reason === "pass-issuance-unconfigured"
        ? "Device linking isn't set up in this version."
        : undefined;
    console.warn("[m1] relay admission failed", {
      status: admission.status,
      reason,
      message: admission.message,
      owner,
      hint
    });
  }, [admission, ownerView]);

  // Reading history is local. The encrypted database opens as soon as the
  // Account Secret is ready; relay admission is a background concern that only
  // decides whether the transport can sync. A build with no usable relay
  // configuration still opens the database, local-only, so a configuration
  // mistake can never hide the reader's own history.
  useEffect(() => {
    if (ownerView.status !== "ready") {
      setRuntime(null);
      setRuntimeError(null);
      return;
    }
    // The certificate supplies the transport URL. While it is being resolved
    // there is nothing safe to dial; a refreshed certificate changes the URL,
    // and the runtime swaps its transport in place instead of reopening the
    // database.
    if (runtimeRelayUrls === null) {
      setRuntime(null);
      setRuntimeError(null);
      return;
    }
    const effectUserId = ownerView.userId;
    const effectOwnerId = ownerView.appOwner.id;
    const effectEpoch = authEpochRef.current;
    const isCurrent = () =>
      authEpochRef.current === effectEpoch &&
      authUserRef.current === effectUserId &&
      ownerView.status === "ready" &&
      ownerView.userId === effectUserId &&
      ownerView.appOwner.id === effectOwnerId;
    const syncable =
      !workspaceReset &&
      removedDevice === null &&
      runtimeRelayUrls.length > 0 &&
      runtimeRelayUrls.every((url) => url !== "") &&
      relayReady() &&
      relayConfigError === null;
    // A changed transport keeps the open runtime mounted while the replacement
    // borrows it; only a different owner's runtime is cleared here.
    setRuntime((current) =>
      current !== null && current.evolu.appOwner.id !== effectOwnerId ? null : current
    );
    let cancelled = false;
    let release: (() => void) | null = null;
    acquireRuntime(ownerView.appOwner, syncable ? runtimeRelayUrls : []).then(
      (acquired) => {
        if (cancelled || !isCurrent()) {
          acquired.release();
          return;
        }
        release = acquired.release;
        setRuntime(acquired.runtime);
        setRuntimeError(null);
      },
      () => {
        if (cancelled || !isCurrent()) return;
        setRuntime(null);
        setRuntimeError("The encrypted conversation database could not be opened.");
      }
    );
    return () => {
      cancelled = true;
      release?.();
    };
  }, [ownerView, relayConfigError, relayReady, removedDevice, runtimeRelayUrls, workspaceReset]);

  // Background device reporting: a ready workspace registers this device and
  // picks up the current envelope scope. Failures are non-blocking except a
  // reset verdict, which switches local history to read-only. Deduped per
  // online/label attempt so renders and online bursts never spam the backend.
  useEffect(() => {
    if (
      ownerView.status !== "ready" ||
      activeRuntime === null ||
      readyOwnerId === null ||
      workspaceReset
    ) {
      return;
    }
    const access = ports.workspaceAccess;
    if (access === undefined) return;
    const userId = ownerView.userId;
    const appOwner = ownerView.appOwner;
    const accountSecret = ownerView.accountSecret;
    const linked = ownerView.linked;
    const label = currentDeviceLabel();
    const key = `${userId}|${label}|${reportAttempt}`;
    if (reportAttemptedRef.current === key || reportInFlightRef.current === key) return;
    const epoch = authEpochRef.current;
    reportInFlightRef.current = key;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRetry = () => {
      if (cancelled) return;
      reportFailuresRef.current += 1;
      const exponent = Math.min(reportFailuresRef.current - 1, 10);
      const delay = Math.max(1, Math.min(reportRetryMs * 2 ** exponent, REPORT_RETRY_MAX_MS));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!cancelled) setReportAttempt((attempt) => attempt + 1);
      }, delay);
    };
    void (async () => {
      try {
        if (storeState.status !== "ready" || storeState.userId !== userId) return;
        const deviceKey = await loadOrCreateDeviceKey({
          userId,
          accountSecret,
          store: createAccountSecretValues(),
          replaceInvalid: linked
        });
        if (cancelled || authEpochRef.current !== epoch || authUserRef.current !== userId) {
          return;
        }
        const ownerAuthPub = base64UrlEncode(identityFrom(appOwner, accountSecret).ownerAuthPub);
        let record: AccountSecretRecord | null = null;
        try {
          record = await storeState.store.load();
        } catch {
          record = null;
        }
        if (cancelled || authEpochRef.current !== epoch || authUserRef.current !== userId) {
          return;
        }
        const report = await access.reportDevice({
          ownerAuthPub,
          ...(record?.locator ? { locator: record.locator } : {}),
          deviceId: deviceKey.deviceId,
          label
        });
        if (cancelled || authEpochRef.current !== epoch || authUserRef.current !== userId) {
          return;
        }
        if (report.kind === "workspace_reset") {
          enterWorkspaceReset();
          return;
        }
        if (report.kind === "error") {
          if (report.error.code === "unavailable") scheduleRetry();
          return;
        }
        if (report.envelopeScope !== null) {
          const latest = record;
          if (
            latest !== null &&
            latest.accountSecret === toBase64Url(accountSecret) &&
            latest.envelopeScope !== report.envelopeScope
          ) {
            try {
              await storeState.store.save({ ...latest, envelopeScope: report.envelopeScope });
            } catch {
              // A failed local scope save is non-blocking; the next report retries.
            }
          }
        }
        if (!cancelled) {
          reportFailuresRef.current = 0;
          reportAttemptedRef.current = key;
        }
      } catch {
        // Device reporting is a background verification. Only an explicit
        // reset verdict changes the UI; transient failures back off and retry.
        scheduleRetry();
      } finally {
        if (reportInFlightRef.current === key) reportInFlightRef.current = null;
      }
    })();
    return () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [
    activeRuntime,
    createAccountSecretValues,
    deviceLabelVersion,
    enterWorkspaceReset,
    ownerView,
    ports.workspaceAccess,
    readyOwnerId,
    reportAttempt,
    reportRetryMs,
    storeState,
    workspaceReset
  ]);

  // Admission changes what the transport may do, never whether the database is
  // open. Nudge the sync engine once the owner is admitted so a workspace that
  // opened before registration does not wait for the next backoff tick.
  useEffect(() => {
    if (workspaceReset || admission.status !== "admitted" || readyOwnerId === null) return;
    if (activeRuntime === null || activeRuntime.evolu.appOwner.id !== readyOwnerId) return;
    if (typeof activeRuntime.evolu.requestSync !== "function") return;
    activeRuntime.evolu.requestSync(readyOwnerId);
  }, [activeRuntime, admission.status, readyOwnerId, workspaceReset]);

  // A cold start with no network has nothing to retry until the platform has a
  // network again. The admission check is local state, so re-run it then.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const retry = () => {
      setAdmissionAttempt((attempt) => attempt + 1);
      reportFailuresRef.current = 0;
      setReportAttempt((attempt) => attempt + 1);
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, []);

  // A relay that answers with a retryable failure while the device stays online
  // would otherwise wait for the reader to find the small Retry. A blocked or
  // unconfigured admission is not retried, because retrying cannot change it.
  useEffect(() => {
    if (ownerView.status !== "ready" || workspaceReset) return;
    if (admission.status !== "retryable" && admission.status !== "error") return;
    if (!relayReady() || relayConfigError !== null) return;
    const timer = setTimeout(() => setAdmissionAttempt((attempt) => attempt + 1), admissionRetryMs);
    return () => clearTimeout(timer);
  }, [
    admission.status,
    admissionRetryMs,
    ownerView.status,
    relayConfigError,
    relayReady,
    workspaceReset
  ]);

  const withBusy = useCallback(async (epoch: number, run: () => Promise<void>) => {
    if (authEpochRef.current !== epoch) return;
    setBusy(true);
    setActionError(null);
    try {
      await run();
    } catch {
      if (authEpochRef.current === epoch) {
        setActionError("The local Account Secret could not be saved. No new account was created.");
      }
    } finally {
      if (authEpochRef.current === epoch) setBusy(false);
    }
  }, []);

  /**
   * New-device completion: copy the linked secret, persist it, derive the same
   * owner as the sender, and open the runtime. The copy is deliberate: the
   * receiving screen zeroizes its own buffer after this returns.
   */
  const linkAccount = useCallback(
    async (accountSecret: Uint8Array) => {
      const userId = authUserId;
      if (
        userId === null ||
        storeState.status !== "ready" ||
        storeState.userId !== userId ||
        ownerView.status !== "linking" ||
        ownerUserId !== userId ||
        authUserRef.current !== userId
      ) {
        throw new Error("The link is no longer for the signed-in account.");
      }
      if (!(accountSecret instanceof Uint8Array) || accountSecret.length !== 32) {
        throw new Error("The linked Account Secret is invalid.");
      }
      const epoch = authEpochRef.current;
      const secret = Uint8Array.from(accountSecret);
      const appOwner = createM1Owner(secret);
      // Atomic create-if-absent: a second tab (or a late link) cannot replace an
      // owner that already exists for this account. Relink keeps the existing
      // record so abandoning the link leaves local history readable.
      try {
        await storeState.store.create(newLinkedAccountSecretRecord(secret, userId));
      } catch (error) {
        if (!(error instanceof AccountSecretStoreError) || error.code !== "exists") throw error;
        const existing = await storeState.store.load();
        if (existing === null || existing.accountSecret !== toBase64Url(secret)) {
          throw new Error("This account already has a different Account Secret.");
        }
      }
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) {
        // Sign-out raced the write. Remove the just-created record so a later
        // flow cannot inherit a link the user did not complete while signed in.
        await storeState.store.clear().catch(() => {});
        throw new Error("Sign-in changed before the link was stored.");
      }
      rememberM1WorkspaceOwner(userId, appOwner.id);
      clearLegacyTranscript(userId);
      setRemovedDevice(null);
      setRelinkOrigin(null);
      relinkClearRef.current = null;
      // Linking a device keeps the account it links to; it never replaces the
      // relay registration.
      clearReplaceIntent(userId);
      replaceIntentRef.current = null;
      // Once the runtime opens, useDeviceCredentials calls appendCurrentDevice
      // and syncs this install's credential under the transferred secret.
      setOwnerView({
        status: "ready",
        userId,
        appOwner,
        accountSecret: secret,
        warning: null,
        linked: true
      });
    },
    [authUserId, ownerUserId, ownerView.status, storeState]
  );

  const startLinking = useCallback(() => {
    const userId = authUserId;
    if (userId === null) return;
    setRecoveryOpen(false);
    setActionError(null);
    setRelinkOrigin(null);
    relinkClearRef.current = null;
    setOwnerView({ status: "linking", userId });
  }, [authUserId]);

  const persistEnvelope = useCallback(
    async (input: {
      readonly userId: string;
      readonly store: AccountSecretStore;
      readonly accountSecret: Uint8Array;
      readonly locator: string;
      readonly version: number;
      readonly envelope: Uint8Array;
      readonly recordCreatedAt: string;
      /** Workspace scope to tag the envelope write with; absent on the legacy flow. */
      readonly scope?: string;
      /** False when only replicating an envelope whose local record already exists. */
      readonly writeLocal: boolean;
      readonly fence: () => boolean;
    }): Promise<{
      saved: boolean;
      error: string | null;
      warning: string | null;
      /** True when the write was refused because the workspace scope was tombstoned. */
      scopeDeleted?: boolean;
    }> => {
      let put: EnvelopePutResult;
      try {
        put = await envelopeClient.put(input.locator, input.envelope, input.version, input.scope);
      } catch (error) {
        return {
          saved: false,
          error: envelopeErrorText(error),
          warning: null,
          scopeDeleted: error instanceof EnvelopeClientError && error.code === "scope-deleted"
        };
      }
      if (!input.fence()) {
        if (input.writeLocal) void envelopeClient.delete(input.locator).catch(() => {});
        return {
          saved: false,
          error: "Sign-in changed before your account was saved. No new account was created.",
          warning: null
        };
      }
      if (input.writeLocal) {
        const record = newAccountSecretRecord(
          input.accountSecret,
          input.locator,
          input.version,
          input.userId,
          () => new Date(input.recordCreatedAt)
        );
        try {
          await input.store.create(record);
        } catch (error) {
          void envelopeClient.delete(input.locator).catch(() => {});
          if (error instanceof AccountSecretStoreError && error.code === "exists") {
            return {
              saved: false,
              error:
                "This device is already set up for this account. Reload before continuing; nothing was overwritten.",
              warning: null
            };
          }
          return {
            saved: false,
            error: "The local Account Secret could not be saved, so nothing was written. Retry.",
            warning: null
          };
        }
        if (!input.fence()) {
          await input.store.clear().catch(() => {});
          void envelopeClient.delete(input.locator).catch(() => {});
          return {
            saved: false,
            error: "Sign-in changed before your account was saved. No new account was created.",
            warning: null
          };
        }
      }
      const warning =
        put.partial === true
          ? `Saving reached some services but failed at: ${(put.failedBases ?? []).join(", ")}. Your account can open, but retry before relying on another service.`
          : null;
      return { saved: true, error: null, warning };
    },
    [envelopeClient]
  );

  const create = useCallback(() => {
    const userId = authUserId;
    if (userId === null || storeState.status !== "ready" || storeState.userId !== userId) return;
    if (
      (ownerView.status !== "onboarding" && ownerView.status !== "workspace-reset-claim") ||
      ownerUserId !== userId
    ) {
      return;
    }
    if (envelopeConfigError !== null) {
      setActionError(envelopeConfigError);
      return;
    }
    const access = ports.workspaceAccess;
    const epoch = authEpochRef.current;
    void withBusy(epoch, async () => {
      const accountSecret = newAccountSecret();
      const recoveryKeyBytes = newRecoveryKey();
      const locator = deriveLocator(recoveryKeyBytes);
      const appOwner = createM1Owner(accountSecret);
      const envelope = sealEnvelope({ accountSecret, recoveryKey: recoveryKeyBytes });
      const recordCreatedAt = new Date().toISOString();
      const fence = () =>
        authEpochRef.current === epoch &&
        authUserRef.current === userId &&
        storeState.status === "ready" &&
        storeState.userId === userId;

      // Legacy flow (no workspace access port, e.g. native): PUT then local
      // record, then reveal. Unchanged from before one-workspace onboarding.
      if (access === undefined) {
        const persisted = await persistEnvelope({
          userId,
          store: storeState.store,
          accountSecret,
          locator,
          version: ENVELOPE_VERSION,
          envelope,
          recordCreatedAt,
          writeLocal: true,
          fence
        });
        if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
        if (!persisted.saved && persisted.error?.startsWith("This device is already set up")) {
          // Another tab created the workspace first. Do not reveal a recovery key
          // for a workspace this tab did not store.
          setActionError(persisted.error);
          setOwnerView({ status: "onboarding", userId });
          return;
        }
        rememberM1WorkspaceOwner(userId, appOwner.id);
        setOwnerView({
          status: "reveal",
          userId,
          appOwner,
          accountSecret,
          locator,
          envelopeVersion: ENVELOPE_VERSION,
          recoveryKey: encodeRecoveryKey(recoveryKeyBytes),
          envelope,
          recordCreatedAt,
          envelopeSaved: persisted.saved,
          envelopeError: persisted.error,
          envelopeWarning: persisted.warning
        });
        return;
      }

      // A leftover replace intent is a user-confirmed reset from the legacy
      // relay flow. With a workspace access port it must reset the workspace
      // through the backend before any claim; without that port the old
      // replace-registration path stays below unchanged.
      if (accessResetDoneRef.current !== userId) {
        const staleIntent = replaceIntentRef.current ?? readReplaceIntent(userId);
        if (staleIntent !== null && staleIntent.userId === userId) {
          const resetError = await callAccessReset();
          if (!fence()) return;
          if (resetError !== null) {
            setActionError(resetErrorMessage(resetError));
            return;
          }
          accessResetDoneRef.current = userId;
          afterResetCreateRef.current = userId;
          clearReplaceIntent(userId);
          replaceIntentRef.current = null;
        }
      }
      const afterResetCreate = afterResetCreateRef.current === userId;

      // One-workspace create: claim → pending record → PUT(scope) → reportDevice
      // (must be active) → clear pending → reveal. Never reveal before active.
      let deviceKey;
      try {
        deviceKey = await loadOrCreateDeviceKey({
          userId,
          accountSecret,
          store: createAccountSecretValues(),
          replaceInvalid: true
        });
      } catch {
        if (authEpochRef.current === epoch) {
          if (afterResetCreate) {
            setActionError(RESET_SUCCEEDED_CREATE_FAILED_COPY);
            setOwnerView({ status: "workspace-reset-claim", userId });
          } else {
            setActionError("Couldn't create your account. Try again.");
          }
        }
        return;
      }
      const ownerAuthPub = base64UrlEncode(identityFrom(appOwner, accountSecret).ownerAuthPub);
      const label = currentDeviceLabel();

      // (2) claim provisions the workspace and returns its scope.
      let scope: string;
      try {
        const claim = await access.claim({ ownerAuthPub, deviceId: deviceKey.deviceId, label });
        if (claim.kind !== "ok") {
          if (authEpochRef.current !== epoch) return;
          if (claim.error.code === "workspace_exists" && !afterResetCreate) {
            setActionError(null);
            await refreshWorkspace(userId, { autoCreate: false });
            return;
          }
          if (afterResetCreate) {
            setActionError(RESET_SUCCEEDED_CREATE_FAILED_COPY);
            setOwnerView({ status: "workspace-reset-claim", userId });
          } else {
            setActionError("Couldn't create your account. Try again.");
          }
          return;
        }
        scope = claim.envelopeScope;
      } catch {
        if (authEpochRef.current === epoch) {
          if (afterResetCreate) {
            setActionError(RESET_SUCCEEDED_CREATE_FAILED_COPY);
            setOwnerView({ status: "workspace-reset-claim", userId });
          } else {
            setActionError("Couldn't create your account. Try again.");
          }
        }
        return;
      }
      if (!fence()) return;
      afterResetCreateRef.current = null;
      accessResetDoneRef.current = null;

      // (3) save the pending local record first, before revealing anything. It
      // carries the recovery key and the sealed envelope so a reload can resume
      // and reveal without losing the key.
      const pendingRecord: AccountSecretRecord = {
        ...newAccountSecretRecord(
          accountSecret,
          locator,
          ENVELOPE_VERSION,
          userId,
          () => new Date(recordCreatedAt)
        ),
        envelopeScope: scope,
        setupPending: true,
        pendingRecoveryKey: toBase64Url(recoveryKeyBytes),
        pendingEnvelope: toBase64Url(envelope)
      };
      try {
        await storeState.store.create(pendingRecord);
      } catch {
        // Never enter the shell without an active verified workspace.
        void access.reset().catch(() => {});
        if (authEpochRef.current === epoch) {
          if (afterResetCreate) {
            setActionError(RESET_SUCCEEDED_CREATE_FAILED_COPY);
            setOwnerView({ status: "workspace-reset-claim", userId });
          } else {
            setActionError("Couldn't create your account. Try again.");
          }
        }
        return;
      }
      if (!fence()) {
        await storeState.store.clear().catch(() => {});
        void access.reset().catch(() => {});
        return;
      }

      // (4) replicate the envelope with the workspace scope (record is pending,
      // so never writeLocal again).
      const persisted = await persistEnvelope({
        userId,
        store: storeState.store,
        accountSecret,
        locator,
        version: ENVELOPE_VERSION,
        envelope,
        recordCreatedAt,
        scope,
        writeLocal: false,
        fence
      });
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
      if (!persisted.saved) {
        // A tombstoned scope means the workspace was reset on another device.
        // The pending record is unreachable, so discard it and re-check on the
        // same signal that handles a `workspace_reset` report.
        if (persisted.scopeDeleted === true) {
          await storeState.store.clear().catch(() => {});
          forgetM1WorkspaceOwner(userId);
          await refreshWorkspace(userId, { autoCreate: false });
          return;
        }
        setActionError("Couldn't finish setup. Try again.");
        setOwnerView({
          status: "workspace-pending",
          userId,
          appOwner,
          accountSecret,
          locator,
          envelopeVersion: ENVELOPE_VERSION,
          envelopeScope: scope,
          envelope,
          recoveryKey: encodeRecoveryKey(recoveryKeyBytes),
          recordCreatedAt
        });
        return;
      }

      // (5) verify active; a reset here discards the pending record, no reveal.
      let report: Awaited<ReturnType<WorkspaceAccess["reportDevice"]>> | null = null;
      try {
        report = await access.reportDevice({
          ownerAuthPub,
          locator,
          deviceId: deviceKey.deviceId,
          label
        });
      } catch {
        report = null;
      }
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
      if (report !== null && report.kind === "workspace_reset") {
        await storeState.store.clear().catch(() => {});
        forgetM1WorkspaceOwner(userId);
        await refreshWorkspace(userId, { autoCreate: false });
        return;
      }
      if (report === null || report.kind !== "active") {
        setActionError("Couldn't finish setup. Try again.");
        setOwnerView({
          status: "workspace-pending",
          userId,
          appOwner,
          accountSecret,
          locator,
          envelopeVersion: ENVELOPE_VERSION,
          envelopeScope: scope,
          envelope,
          recoveryKey: encodeRecoveryKey(recoveryKeyBytes),
          recordCreatedAt
        });
        return;
      }

      // (6) clear the pending marker, then reveal.
      const clearedRecord: AccountSecretRecord = {
        ...newAccountSecretRecord(
          accountSecret,
          locator,
          ENVELOPE_VERSION,
          userId,
          () => new Date(recordCreatedAt)
        ),
        envelopeScope: scope
      };
      try {
        await storeState.store.save(clearedRecord);
      } catch {
        if (authEpochRef.current === epoch) setActionError("Couldn't finish setup. Try again.");
        return;
      }
      if (!fence()) return;
      rememberM1WorkspaceOwner(userId, appOwner.id);
      setOwnerView({
        status: "reveal",
        userId,
        appOwner,
        accountSecret,
        locator,
        envelopeVersion: ENVELOPE_VERSION,
        recoveryKey: encodeRecoveryKey(recoveryKeyBytes),
        envelope,
        recordCreatedAt,
        envelopeSaved: true,
        envelopeError: null,
        envelopeWarning: persisted.warning,
        envelopeScope: scope
      });
    });
  }, [
    authUserId,
    callAccessReset,
    createAccountSecretValues,
    envelopeConfigError,
    newAccountSecret,
    newRecoveryKey,
    ownerView.status,
    ownerUserId,
    persistEnvelope,
    ports.workspaceAccess,
    refreshWorkspace,
    storeState,
    withBusy
  ]);

  useEffect(() => {
    if (autoCreateAttempt === 0) return;
    const userId = authUserId;
    if (userId === null || autoCreateRef.current !== userId) return;
    if (storeState.status !== "ready" || storeState.userId !== userId) return;
    if (
      ownerView.status !== "onboarding" ||
      ownerView.userId !== userId ||
      ownerView.mode !== "create"
    ) {
      return;
    }
    autoCreateRef.current = null;
    create();
  }, [autoCreateAttempt, authUserId, create, ownerView, storeState]);

  const retryEnvelope = useCallback(() => {
    if (ownerView.status !== "reveal") return;
    if (storeState.status !== "ready" || storeState.userId !== ownerView.userId) return;
    const epoch = authEpochRef.current;
    const userId = ownerView.userId;
    const view = ownerView;
    void withBusy(epoch, async () => {
      const fence = () =>
        authEpochRef.current === epoch &&
        authUserRef.current === userId &&
        storeState.status === "ready" &&
        storeState.userId === userId;
      const persisted = await persistEnvelope({
        userId: view.userId,
        store: storeState.store,
        accountSecret: view.accountSecret,
        locator: view.locator,
        version: view.envelopeVersion,
        envelope: view.envelope,
        recordCreatedAt: view.recordCreatedAt,
        scope: view.envelopeScope ?? undefined,
        writeLocal: !view.envelopeSaved,
        fence
      });
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
      setOwnerView((current) =>
        current.status === "reveal" && current.userId === view.userId
          ? {
              ...current,
              envelopeSaved: persisted.saved,
              envelopeError: persisted.error,
              envelopeWarning: persisted.warning
            }
          : current
      );
    });
  }, [ownerView, persistEnvelope, storeState, withBusy]);

  const resumeWorkspaceCreate = useCallback(
    async (view: Extract<OwnerView, { status: "workspace-pending" }>) => {
      const access = ports.workspaceAccess;
      if (access === undefined) return;
      if (storeState.status !== "ready" || storeState.userId !== view.userId) return;
      const epoch = authEpochRef.current;
      void withBusy(epoch, async () => {
        const fence = () =>
          authEpochRef.current === epoch &&
          authUserRef.current === view.userId &&
          storeState.status === "ready" &&
          storeState.userId === view.userId;
        let deviceKey;
        try {
          deviceKey = await loadOrCreateDeviceKey({
            userId: view.userId,
            accountSecret: view.accountSecret,
            store: createAccountSecretValues(),
            replaceInvalid: true
          });
        } catch {
          if (authEpochRef.current === epoch) setActionError("Couldn't finish setup. Try again.");
          return;
        }
        const ownerAuthPub = base64UrlEncode(
          identityFrom(view.appOwner, view.accountSecret).ownerAuthPub
        );
        const label = currentDeviceLabel();
        const persisted = await persistEnvelope({
          userId: view.userId,
          store: storeState.store,
          accountSecret: view.accountSecret,
          locator: view.locator,
          version: view.envelopeVersion,
          envelope: view.envelope,
          recordCreatedAt: view.recordCreatedAt,
          scope: view.envelopeScope,
          writeLocal: false,
          fence
        });
        if (authEpochRef.current !== epoch || authUserRef.current !== view.userId) return;
        if (!persisted.saved) {
          if (persisted.scopeDeleted === true) {
            await storeState.store.clear().catch(() => {});
            forgetM1WorkspaceOwner(view.userId);
            await refreshWorkspace(view.userId, { autoCreate: false });
            return;
          }
          setActionError("Couldn't finish setup. Try again.");
          return;
        }
        let report: Awaited<ReturnType<WorkspaceAccess["reportDevice"]>> | null = null;
        try {
          report = await access.reportDevice({
            ownerAuthPub,
            locator: view.locator,
            deviceId: deviceKey.deviceId,
            label
          });
        } catch {
          report = null;
        }
        if (authEpochRef.current !== epoch || authUserRef.current !== view.userId) return;
        if (report !== null && report.kind === "workspace_reset") {
          await storeState.store.clear().catch(() => {});
          forgetM1WorkspaceOwner(view.userId);
          await refreshWorkspace(view.userId, { autoCreate: false });
          return;
        }
        if (report === null || report.kind !== "active") {
          setActionError("Couldn't finish setup. Try again.");
          return;
        }
        const clearedRecord: AccountSecretRecord = {
          ...newAccountSecretRecord(
            view.accountSecret,
            view.locator,
            view.envelopeVersion,
            view.userId,
            () => new Date(view.recordCreatedAt)
          ),
          envelopeScope: view.envelopeScope
        };
        try {
          await storeState.store.save(clearedRecord);
        } catch {
          if (authEpochRef.current === epoch) setActionError("Couldn't finish setup. Try again.");
          return;
        }
        if (!fence()) return;
        rememberM1WorkspaceOwner(view.userId, view.appOwner.id);
        setOwnerView({
          status: "reveal",
          userId: view.userId,
          appOwner: view.appOwner,
          accountSecret: view.accountSecret,
          locator: view.locator,
          envelopeVersion: view.envelopeVersion,
          recoveryKey: view.recoveryKey,
          envelope: view.envelope,
          recordCreatedAt: view.recordCreatedAt,
          envelopeSaved: true,
          envelopeError: null,
          envelopeWarning: persisted.warning,
          envelopeScope: view.envelopeScope
        });
      });
    },
    [
      createAccountSecretValues,
      persistEnvelope,
      ports.workspaceAccess,
      refreshWorkspace,
      storeState,
      withBusy
    ]
  );

  const resumeSetupIncomplete = useCallback(
    async (runUserId: string) => {
      const access = ports.workspaceAccess;
      if (access === undefined) return;
      if (storeState.status !== "ready" || storeState.userId !== runUserId) return;
      const epoch = authEpochRef.current;
      void withBusy(epoch, async () => {
        const fence = () =>
          authEpochRef.current === epoch &&
          authUserRef.current === runUserId &&
          storeState.status === "ready" &&
          storeState.userId === runUserId;

        let record: AccountSecretRecord | null;
        try {
          record = await storeState.store.load();
        } catch {
          if (authEpochRef.current === epoch) setActionError("Couldn't finish setup. Try again.");
          return;
        }
        if (record === null || record.setupPending !== true) {
          await refreshWorkspace(runUserId);
          return;
        }

        // A pending record missing the recovery key, the sealed envelope, a
        // locator, or a version cannot finish the create without losing the key.
        // Discard it and re-check instead of revealing an unrecoverable workspace.
        if (
          record.pendingRecoveryKey === undefined ||
          record.pendingRecoveryKey === null ||
          record.pendingEnvelope === undefined ||
          record.pendingEnvelope === null ||
          record.locator === null ||
          record.envelopeVersion === null
        ) {
          await storeState.store.clear().catch(() => {});
          forgetM1WorkspaceOwner(runUserId);
          await refreshWorkspace(runUserId);
          return;
        }

        const accountSecret = decodeStoredSecret(record);
        const appOwner = createM1Owner(accountSecret);
        let recoveryKeyBytes: Uint8Array;
        let envelope: Uint8Array;
        try {
          recoveryKeyBytes = base64UrlDecode(record.pendingRecoveryKey, RECOVERY_KEY_BYTES);
          envelope = base64UrlDecode(record.pendingEnvelope, ENVELOPE_BYTES);
        } catch {
          await storeState.store.clear().catch(() => {});
          forgetM1WorkspaceOwner(runUserId);
          await refreshWorkspace(runUserId);
          return;
        }
        const recoveryKey = encodeRecoveryKey(recoveryKeyBytes);

        let deviceKey;
        try {
          deviceKey = await loadOrCreateDeviceKey({
            userId: runUserId,
            accountSecret,
            store: createAccountSecretValues(),
            replaceInvalid: true
          });
        } catch {
          if (authEpochRef.current === epoch) setActionError("Couldn't finish setup. Try again.");
          return;
        }
        const ownerAuthPub = base64UrlEncode(identityFrom(appOwner, accountSecret).ownerAuthPub);
        const label = currentDeviceLabel();

        // Re-PUT the envelope if the original write was not confirmed, then
        // verify active before clearing the pending marker.
        const persisted = await persistEnvelope({
          userId: runUserId,
          store: storeState.store,
          accountSecret,
          locator: record.locator,
          version: record.envelopeVersion,
          envelope,
          recordCreatedAt: record.createdAt,
          scope: record.envelopeScope ?? undefined,
          writeLocal: false,
          fence
        });
        if (authEpochRef.current !== epoch || authUserRef.current !== runUserId) return;
        if (!persisted.saved) {
          if (persisted.scopeDeleted === true) {
            await storeState.store.clear().catch(() => {});
            forgetM1WorkspaceOwner(runUserId);
            await refreshWorkspace(runUserId, { autoCreate: false });
            return;
          }
          setActionError("Couldn't finish setup. Try again.");
          return;
        }

        let report: Awaited<ReturnType<WorkspaceAccess["reportDevice"]>> | null = null;
        try {
          report = await access.reportDevice({
            ownerAuthPub,
            locator: record.locator,
            deviceId: deviceKey.deviceId,
            label
          });
        } catch {
          report = null;
        }
        if (authEpochRef.current !== epoch || authUserRef.current !== runUserId) return;
        if (report !== null && report.kind === "workspace_reset") {
          await storeState.store.clear().catch(() => {});
          forgetM1WorkspaceOwner(runUserId);
          await refreshWorkspace(runUserId, { autoCreate: false });
          return;
        }
        if (report === null || report.kind !== "active") {
          setActionError("Couldn't finish setup. Try again.");
          return;
        }

        // Clear the pending marker, then reveal the recovery key.
        const clearedRecord: AccountSecretRecord = {
          ...newAccountSecretRecord(
            accountSecret,
            record.locator,
            record.envelopeVersion,
            runUserId,
            () => new Date(record.createdAt)
          ),
          envelopeScope: record.envelopeScope ?? undefined
        };
        try {
          await storeState.store.save(clearedRecord);
        } catch {
          if (authEpochRef.current === epoch) setActionError("Couldn't finish setup. Try again.");
          return;
        }
        if (!fence()) return;
        rememberM1WorkspaceOwner(runUserId, appOwner.id);
        setOwnerView({
          status: "reveal",
          userId: runUserId,
          appOwner,
          accountSecret,
          locator: record.locator,
          envelopeVersion: record.envelopeVersion,
          recoveryKey,
          envelope,
          recordCreatedAt: record.createdAt,
          envelopeSaved: true,
          envelopeError: null,
          envelopeWarning: persisted.warning,
          envelopeScope: record.envelopeScope ?? undefined
        });
      });
    },
    [
      createAccountSecretValues,
      persistEnvelope,
      ports.workspaceAccess,
      refreshWorkspace,
      storeState,
      withBusy
    ]
  );

  const finishReset = useCallback(
    (runUserId: string) => {
      const access = ports.workspaceAccess;
      if (access === undefined) return;
      void withBusy(authEpochRef.current, async () => {
        const resetError = await callAccessReset();
        if (resetError !== null) {
          setActionError(resetErrorMessage(resetError));
          await refreshWorkspace(runUserId);
          return;
        }
        accessResetDoneRef.current = runUserId;
        afterResetCreateRef.current = runUserId;
        clearReplaceIntent(runUserId);
        replaceIntentRef.current = null;
        await refreshWorkspace(runUserId);
      });
    },
    [callAccessReset, ports.workspaceAccess, refreshWorkspace, withBusy]
  );

  const deleteWorkspace = useCallback(
    (runUserId: string) => {
      const access = ports.workspaceAccess;
      if (access === undefined) return;
      void withBusy(authEpochRef.current, async () => {
        if (accessResetDoneRef.current !== runUserId) {
          const resetError = await callAccessReset();
          if (resetError !== null) {
            setActionError(resetErrorMessage(resetError));
            await refreshWorkspace(runUserId);
            return;
          }
          accessResetDoneRef.current = runUserId;
          clearReplaceIntent(runUserId);
          replaceIntentRef.current = null;
        }
        if (storeState.status === "ready" && storeState.userId === runUserId) {
          try {
            await storeState.store.clear();
          } catch {
            setActionError("The local device data could not be deleted.");
            return;
          }
          forgetM1WorkspaceOwner(runUserId);
        }
        startAutoCreate(runUserId);
      });
    },
    [
      callAccessReset,
      ports.workspaceAccess,
      refreshWorkspace,
      startAutoCreate,
      storeState,
      withBusy
    ]
  );

  const restore = useCallback(
    (input: string) => {
      const userId = authUserId;
      if (userId === null || storeState.status !== "ready" || storeState.userId !== userId) return;
      if (ownerView.status !== "onboarding" || ownerUserId !== userId) return;
      if (envelopeConfigError !== null) {
        setActionError(envelopeConfigError);
        return;
      }
      const epoch = authEpochRef.current;
      const joinMode = ownerView.mode === "join";
      void withBusy(epoch, async () => {
        let recoveryKey: Uint8Array;
        try {
          recoveryKey = decodeRecoveryKey(input);
        } catch (error) {
          if (authEpochRef.current === epoch) {
            setActionError(joinMode ? joinRestoreErrorText(error) : restoreErrorText(error));
          }
          return;
        }
        const locator = deriveLocator(recoveryKey);
        let candidates;
        try {
          candidates = await envelopeClient.getCandidates(locator);
        } catch (error) {
          if (authEpochRef.current === epoch) {
            setActionError(joinMode ? joinRestoreErrorText(error) : restoreErrorText(error));
          }
          return;
        }
        if (candidates.length === 0) {
          if (authEpochRef.current === epoch) {
            setActionError(
              joinMode
                ? "That key didn't work. Check you pasted all of it."
                : "Nothing was found for this recovery key. Check the key and try again. No new account was created."
            );
          }
          return;
        }
        let pinnedVersion: number | null = null;
        try {
          const existing = await storeState.store.load();
          pinnedVersion = existing?.pinnedEnvelopeVersion ?? null;
        } catch {
          if (authEpochRef.current === epoch) {
            setActionError(
              "A local account record exists but cannot be read, so restore is blocked. Start over only if you accept losing this device's local owner record."
            );
          }
          return;
        }
        let opened;
        try {
          opened = openHighestEnvelope(
            candidates,
            (bytes) => openEnvelope(bytes, recoveryKey),
            pinnedVersion
          );
        } catch (error) {
          if (authEpochRef.current === epoch) {
            setActionError(joinMode ? joinRestoreErrorText(error) : restoreErrorText(error));
          }
          return;
        }
        const appOwner = createM1Owner(opened.accountSecret);
        const now = new Date().toISOString();
        const record: AccountSecretRecord = {
          ...newAccountSecretRecord(
            opened.accountSecret,
            locator,
            opened.candidate.version,
            userId
          ),
          acknowledgedAt: now
        };
        try {
          await storeState.store.create(record);
        } catch (error) {
          if (authEpochRef.current === epoch) {
            setActionError(
              error instanceof AccountSecretStoreError && error.code === "exists"
                ? "This device is already set up for this account. Reload before restoring; nothing was overwritten."
                : "Cottage couldn't save its key on this device, so no account was opened."
            );
          }
          return;
        }
        if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
        rememberM1WorkspaceOwner(userId, appOwner.id);
        clearLegacyTranscript(userId);
        // Restoring an account is not a replacement: the account it belongs to
        // is the one that was removed, if any. Clear a leftover reset intent.
        clearReplaceIntent(userId);
        replaceIntentRef.current = null;
        const warning =
          opened.tampered && opened.failedVersion !== null
            ? `A newer saved copy (version ${opened.failedVersion}) failed to open. It was flagged as damaged and was not used. This device restored version ${opened.candidate.version} instead.`
            : null;
        setOwnerView({
          status: "ready",
          userId,
          appOwner,
          accountSecret: opened.accountSecret,
          warning,
          linked: false
        });
      });
    },
    [authUserId, envelopeClient, envelopeConfigError, ownerView, ownerUserId, storeState, withBusy]
  );

  const acknowledge = useCallback(() => {
    if (authUserId === null || storeState.status !== "ready" || storeState.userId !== authUserId) {
      return;
    }
    if (ownerView.status === "reveal" && !ownerView.envelopeSaved) return;
    if (ownerView.status !== "reveal" && ownerView.status !== "needs-confirmation") {
      return;
    }
    if (ownerView.userId !== authUserId) return;
    const epoch = authEpochRef.current;
    const userId = authUserId;
    const view = ownerView;
    void withBusy(epoch, async () => {
      await storeState.store.acknowledge(new Date().toISOString());
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
      clearLegacyTranscript(userId);
      setOwnerView({
        status: "ready",
        userId,
        appOwner: view.appOwner,
        accountSecret: view.accountSecret,
        warning: view.status === "reveal" ? view.envelopeWarning : null,
        linked: false
      });
    });
  }, [authUserId, ownerView, storeState, withBusy]);

  /** True only while `store` still holds the record this view describes. */
  const ownerRecordMatches = useCallback(
    async (view: OwnerView, store: AccountSecretStore): Promise<boolean> => {
      const expected =
        view.status === "reveal"
          ? { createdAt: view.recordCreatedAt, accountSecret: toBase64Url(view.accountSecret) }
          : view.status === "needs-confirmation"
            ? { createdAt: view.record.createdAt, accountSecret: view.record.accountSecret }
            : null;

      let existing: AccountSecretRecord | null;
      try {
        existing = await store.load();
      } catch (error) {
        if (error instanceof AccountSecretStoreError && error.code === "corrupt") {
          existing = null;
        } else {
          throw error;
        }
      }

      if (expected !== null) {
        // Only the record this flow created may be cleared. A stale tab must not
        // delete a newer record written by another tab.
        if (
          existing !== null &&
          (existing.createdAt !== expected.createdAt ||
            existing.accountSecret !== expected.accountSecret)
        ) {
          return false;
        }
      } else if (existing !== null) {
        // The corrupt view is stale; a valid record now exists for this account.
        return false;
      }
      return true;
    },
    []
  );

  /** Removes the verified record and its envelope. */
  const discardOwnerRecord = useCallback(
    async (view: OwnerView, store: AccountSecretStore): Promise<void> => {
      if (view.status === "reveal") {
        await envelopeClient.delete(view.locator).catch(() => {});
      } else if (view.status === "needs-confirmation" && view.record.locator !== null) {
        await envelopeClient.delete(view.record.locator).catch(() => {});
      }
      await store.clear();
    },
    [envelopeClient]
  );

  const startOver = useCallback(() => {
    const userId = authUserId;
    if (userId === null || storeState.status !== "ready" || storeState.userId !== userId) return;
    if (
      ownerView.status !== "reveal" &&
      ownerView.status !== "needs-confirmation" &&
      ownerView.status !== "corrupt"
    ) {
      return;
    }
    const epoch = authEpochRef.current;
    const view = ownerView;
    const access = ports.workspaceAccess;
    void withBusy(epoch, async () => {
      if (!(await ownerRecordMatches(view, storeState.store))) {
        if (authEpochRef.current === epoch) {
          setActionError(
            "This account changed in another tab. Reload before starting over; nothing was cleared."
          );
        }
        return;
      }
      if (access !== undefined) {
        if (accessResetDoneRef.current !== userId) {
          const resetError = await callAccessReset();
          if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
          if (resetError !== null) {
            setActionError(resetErrorMessage(resetError));
            return;
          }
          accessResetDoneRef.current = userId;
          clearReplaceIntent(userId);
          replaceIntentRef.current = null;
        }
      }
      // The old owner's database must go while its identity is still known and
      // retryable. A corrupt record has no owner identity, so there is no
      // owner-scoped database to name.
      if (view.status !== "corrupt") {
        const deleted = await deleteOwnerLocalDatabase(view.appOwner, view.accountSecret);
        if (deleted !== "deleted") {
          if (authEpochRef.current === epoch) {
            setActionError(
              deleted === "mismatch"
                ? "This account changed in another tab. Reload before starting over; nothing was deleted."
                : deleted === "held"
                  ? "Another tab has this account open. Close it, then retry starting over."
                  : "The local device data could not be deleted."
            );
          }
          return;
        }
      }
      try {
        await discardOwnerRecord(view, storeState.store);
      } catch {
        if (authEpochRef.current === epoch) {
          setActionError("The local device data could not be deleted.");
        }
        return;
      }
      forgetM1WorkspaceOwner(userId);
      // The workspace this identity pointed at no longer exists.
      void offlineSession.clear();
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
      if (access !== undefined) {
        clearReplaceIntent(userId);
        replaceIntentRef.current = null;
        startAutoCreate(userId);
        return;
      }
      // Start-over is the only flow that may replace a relay registration. The
      // intent is user-confirmed and one-shot; it is cleared on admission.
      const intent: ReplaceIntent = {
        userId,
        previousOwnerId: view.status === "corrupt" ? null : view.appOwner.id
      };
      writeReplaceIntent(intent);
      replaceIntentRef.current = intent;
      setOwnerView({ status: "onboarding", userId });
    });
  }, [
    authUserId,
    callAccessReset,
    deleteOwnerLocalDatabase,
    discardOwnerRecord,
    offlineSession,
    ownerRecordMatches,
    ownerView,
    ports.workspaceAccess,
    startAutoCreate,
    storeState,
    withBusy
  ]);

  const resetLegacy = useCallback(() => {
    const userId = authUserId;
    if (
      userId === null ||
      ownerView.status !== "legacy" ||
      storeState.status !== "ready" ||
      storeState.userId !== userId
    ) {
      return;
    }
    const epoch = authEpochRef.current;
    const access = ports.workspaceAccess;
    void withBusy(epoch, async () => {
      if (access !== undefined) {
        if (accessResetDoneRef.current !== userId) {
          const resetError = await callAccessReset();
          if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
          if (resetError !== null) {
            setActionError(resetErrorMessage(resetError));
            return;
          }
          accessResetDoneRef.current = userId;
          clearReplaceIntent(userId);
          replaceIntentRef.current = null;
        }
      }
      try {
        await storeState.store.clearLegacyMnemonic();
      } catch {
        if (authEpochRef.current === epoch) {
          setActionError("The local device data could not be deleted.");
        }
        return;
      }
      forgetM1WorkspaceOwner(userId);
      void offlineSession.clear();
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
      if (access !== undefined) {
        startAutoCreate(userId);
        return;
      }
      // The pre-release reset is an explicit reset too: the account's relay
      // registration is replaced by the new owner on its next admission.
      const intent: ReplaceIntent = { userId, previousOwnerId: null };
      writeReplaceIntent(intent);
      replaceIntentRef.current = intent;
      setOwnerView({ status: "onboarding", userId });
    });
  }, [
    authUserId,
    callAccessReset,
    offlineSession,
    ownerView.status,
    ports.workspaceAccess,
    startAutoCreate,
    storeState,
    withBusy
  ]);

  const history = useMemo<M1ChatHistory | null>(() => {
    if (
      !activeRuntime ||
      historyState.status !== "ready" ||
      authUserId === null ||
      readyOwnerId === null ||
      activeRuntime.evolu.appOwner.id !== readyOwnerId
    ) {
      return null;
    }
    return {
      userId: authUserId,
      records: historyState.records,
      projects: activeRuntime.repository.getProjects(),
      repository: activeRuntime.repository,
      memory: activeRuntime.memoryRepository,
      status: historyState.status,
      error: historyState.error,
      notices: [],
      syncStatus,
      appendMessage: (conversation, message, options) =>
        activeRuntime.repository.appendMessage(conversation, message, options),
      branchConversation: (conversation) =>
        activeRuntime.repository.branchConversation(conversation),
      removeMessage: (_conversationId, messageId) =>
        activeRuntime.repository.removeMessage(messageId),
      setConversationModel: (conversationId, model) =>
        activeRuntime.repository.setConversationModel(conversationId, model),
      setConversationProject: (conversationId, projectId) =>
        activeRuntime.repository.setConversationProject(conversationId, projectId),
      deleteConversation: (conversationId) =>
        activeRuntime.repository.deleteConversation(conversationId),
      createProject: (name) => activeRuntime.repository.createProject(name),
      renameProject: (projectId, name) => activeRuntime.repository.renameProject(projectId, name),
      deleteProject: (projectId) => activeRuntime.repository.deleteProject(projectId),
      setProjectInstructions: (projectId, text) =>
        activeRuntime.repository.setProjectInstructions(projectId, text),
      clearAll: () => activeRuntime.repository.clearAll()
    };
  }, [activeRuntime, authUserId, historyState, memoryState.memories, readyOwnerId, syncStatus]);

  // The settings page is rendered by `M1Chat`, so export data reaches it
  // through a provider. `null` conversations means the records are not
  // readable yet, which the sheet reports instead of offering an empty
  // archive. Signed-in state comes from the auth id, because the native device
  // flow never learns the email address.
  const exportSource = useMemo<M1ExportSource>(
    () => ({
      signedIn: authUserId !== null,
      // Same rule as `useM1Auth` (`nativeSignIn ? "native" : "web"`); the prop
      // is either present or absent, never null.
      authMode: nativeSignIn === undefined ? "web" : "native",
      conversations: history?.records ?? null
    }),
    [authUserId, history, nativeSignIn]
  );

  /**
   * Deletes this install's Account Secret, device key, certificate, and local
   * Evolu database. The database goes first: if it cannot be deleted, the
   * identity is retained and the caller keeps the retry surface.
   */
  const clearLocalDeviceIdentity = useCallback(
    async (
      appOwner: AppOwner,
      expectedAccountSecret: Uint8Array
    ): Promise<"deleted" | "mismatch" | "held" | "failed"> => {
      const userId = authUserId;
      if (userId === null || storeState.status !== "ready" || storeState.userId !== userId) {
        return "failed";
      }
      const epoch = authEpochRef.current;
      setBusy(true);
      setActionError(null);
      try {
        const deleted = await deleteOwnerLocalDatabase(appOwner, expectedAccountSecret);
        if (deleted === "held") {
          if (authEpochRef.current === epoch) {
            setActionError(
              "Another tab has this account open. Close it, then retry deleting local data."
            );
            // Do not keep the held instance mounted; its next error would look
            // like unreadable history instead of a named lock conflict.
            setRuntime(null);
          }
          return "held";
        }
        if (deleted !== "deleted") {
          if (authEpochRef.current === epoch) {
            setActionError(
              deleted === "mismatch"
                ? "This account changed in another tab. Reload before deleting local data; nothing was deleted."
                : "The local device data could not be deleted."
            );
          }
          return deleted;
        }
        if (authEpochRef.current !== epoch || authUserRef.current !== userId) return "failed";

        // No runtime or transport may recreate the identity while it is being
        // cleared. The removed-device view stays mounted until this succeeds.
        setRuntime(null);
        const values = createAccountSecretValues();
        await values.delete(deviceKeyStorageKey(userId));
        await values.delete(`${DEVICE_CERT_KEY_PREFIX}${userId}`);
        await storeState.store.clear();
        if (authEpochRef.current !== epoch || authUserRef.current !== userId) return "failed";
        forgetM1WorkspaceOwner(userId);
        void offlineSession.clear();
        return "deleted";
      } catch {
        if (authEpochRef.current === epoch) {
          setActionError("The local device data could not be deleted.");
        }
        return "failed";
      } finally {
        if (authEpochRef.current === epoch) setBusy(false);
      }
    },
    [authUserId, createAccountSecretValues, deleteOwnerLocalDatabase, offlineSession, storeState]
  );

  /**
   * Relink is identity-only: it removes the device key and certificate so the
   * link mints a new device, but keeps the Account Secret and the Evolu
   * database. Abandoning or refusing the link therefore leaves local history,
   * including unsynced changes, readable on the next open.
   */
  const clearDeviceIdentityOnly = useCallback(
    async (appOwner: AppOwner): Promise<boolean> => {
      const userId = authUserId;
      if (userId === null || storeState.status !== "ready" || storeState.userId !== userId) {
        return false;
      }
      const epoch = authEpochRef.current;
      setBusy(true);
      setActionError(null);
      try {
        const values = createAccountSecretValues();
        await values.delete(deviceKeyStorageKey(userId));
        await values.delete(`${DEVICE_CERT_KEY_PREFIX}${userId}`);
        if (authEpochRef.current !== epoch || authUserRef.current !== userId) return false;
        forgetM1WorkspaceOwner(userId);
        void offlineSession.clear();
        setRuntime(null);
        await disposeRuntime(appOwner);
        return true;
      } catch {
        if (authEpochRef.current === epoch) {
          setActionError("The local device data could not be deleted.");
        }
        return false;
      } finally {
        if (authEpochRef.current === epoch) setBusy(false);
      }
    },
    [authUserId, createAccountSecretValues, disposeRuntime, offlineSession, storeState]
  );

  const deleteLocalData = useCallback(() => {
    const userId = authUserId;
    if (userId === null || ownerView.status !== "ready") return;
    const view = ownerView;
    const epoch = authEpochRef.current;
    const access = ports.workspaceAccess;
    // Keep the removed-device view until the deletion settles. On failure the
    // caller still sees the error and can retry with the identity intact.
    void (async () => {
      const deleted = await clearLocalDeviceIdentity(view.appOwner, view.accountSecret);
      if (deleted !== "deleted") return;
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) return;
      // Removing a local device is not a workspace reset: never delete the
      // backend workspace here. A new workspace created from here is a normal
      // registration, so no replace intent may leak into it. Clear it while the
      // removed-device view is still mounted: the ready view must never
      // re-render between these updates.
      clearReplaceIntent(userId);
      replaceIntentRef.current = null;
      setRemovedDevice(null);
      if (access !== undefined) {
        // Re-check the backend so an existing workspace lands on join; only a
        // backend `none` state reaches create.
        await refreshWorkspace(userId);
      } else {
        setOwnerView({ status: "onboarding", userId });
      }
    })();
  }, [authUserId, clearLocalDeviceIdentity, ownerView, ports.workspaceAccess, refreshWorkspace]);

  const relinkDevice = useCallback(() => {
    const userId = authUserId;
    if (userId === null || ownerView.status !== "ready") return;
    const { appOwner } = ownerView;
    setRelinkOrigin(ownerView);
    setOwnerView({ status: "linking", userId });
    const clearing = clearDeviceIdentityOnly(appOwner);
    relinkClearRef.current = clearing;
    void clearing;
  }, [authUserId, clearDeviceIdentityOnly, ownerView]);

  /** Cancel or refuse a relink back to the removed-device view, not onboarding. */
  const returnFromRelink = useCallback(async () => {
    const origin = relinkOrigin;
    const userId = authUserId;
    // Wait for the in-flight identity clear before restoring the ready view.
    // Restoring first would let the effect acquire a runtime that the clear
    // then disposes, with no further effect run to reopen it.
    const clearing = relinkClearRef.current;
    relinkClearRef.current = null;
    if (clearing !== null) await clearing;
    setRelinkOrigin(null);
    if (origin !== null && origin.userId === userId) {
      setOwnerView(origin);
      return;
    }
    if (userId !== null) setOwnerView({ status: "onboarding", userId });
  }, [authUserId, relinkOrigin]);

  // A certificate refusal is terminal for sync, not for local history. Name it
  // here so the app never reads as merely waiting; `device_revoked` is excluded
  // because the removed-device screen outranks the shell.
  const certificateCopy =
    deviceCert.ownerId === readyOwnerId
      ? deviceCertificateNoticeCopy({
          error: deviceCert.error,
          enforced: deviceCert.enforced,
          withheld: deviceCert.withheld
        })
      : null;
  const certificateNotice: DeviceCertificateNoticeConfig | null =
    certificateCopy === null || removedDevice !== null
      ? null
      : {
          copy: certificateCopy,
          busy,
          onAction: (action) => {
            if (action === "manage-devices") {
              openDevices();
              return;
            }
            if (action === "relink") {
              relinkDevice();
              return;
            }
            // `sign-in` is handled by the chat shell, which owns the session.
            deviceCert.refresh();
          }
        };

  /**
   * Expired-session escape: delete the dead cookie session and return to the
   * sign-in surface. A full navigation re-reads the (now null) session so the
   * auth gate mounts fresh instead of re-rendering the same 401.
   */
  const handleExpiredSignOut = useCallback(() => {
    void (async () => {
      try {
        await sessionPort.signOut();
      } catch {
        // The dead session is not the point: the navigation below still lands
        // on a signed-out surface that offers a fresh sign-in.
      }
      if (typeof window !== "undefined") {
        try {
          window.location.assign("/");
        } catch {
          // A test or sandbox may not implement navigation.
        }
      }
    })();
  }, [sessionPort]);

  const openResetSignOut = useCallback(() => {
    resetDialogReturnFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setResetClearError(null);
    setResetConfirmOpen(true);
  }, []);

  useEffect(() => {
    if (resetConfirmOpen) return;
    const target = resetDialogReturnFocusRef.current;
    resetDialogReturnFocusRef.current = null;
    if (target !== null && target.isConnected) target.focus();
  }, [resetConfirmOpen]);

  const handleResetSignOut = useCallback(() => {
    const userId = authUserId;
    if (userId === null || ownerView.status !== "ready") return;
    const view = ownerView;
    const epoch = authEpochRef.current;
    setResetClearError(null);
    setResetClearing(true);
    void (async () => {
      const deleted = await clearLocalDeviceIdentity(view.appOwner, view.accountSecret);
      if (deleted !== "deleted") {
        if (authEpochRef.current === epoch) {
          setResetClearing(false);
          setResetClearError("Couldn't clear this device. Try again.");
        }
        return;
      }
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) {
        setResetClearing(false);
        return;
      }
      setResetConfirmOpen(false);
      try {
        await sessionPort.signOut();
      } catch {
        // The navigation below still lands on a signed-out sign-in surface.
      }
      setResetClearing(false);
      if (typeof window !== "undefined") {
        try {
          window.location.assign("/");
        } catch {
          // A test or sandbox may not implement navigation.
        }
      }
    })();
  }, [authUserId, clearLocalDeviceIdentity, ownerView, sessionPort]);

  const openJoinReset = useCallback(() => {
    joinResetReturnFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setJoinResetError(null);
    setJoinResetOpen(true);
  }, []);

  useEffect(() => {
    if (joinResetOpen) return;
    const target = joinResetReturnFocusRef.current;
    joinResetReturnFocusRef.current = null;
    if (target !== null && target.isConnected) target.focus();
  }, [joinResetOpen]);

  const confirmJoinReset = useCallback(() => {
    const userId = authUserId;
    if (userId === null || storeState.status !== "ready" || storeState.userId !== userId) return;
    if (ports.workspaceAccess === undefined || joinResetBusy) return;
    const epoch = authEpochRef.current;
    setJoinResetBusy(true);
    setJoinResetError(null);
    void (async () => {
      const resetError = await callAccessReset();
      if (authEpochRef.current !== epoch || authUserRef.current !== userId) {
        setJoinResetBusy(false);
        return;
      }
      if (resetError !== null) {
        setJoinResetBusy(false);
        setJoinResetError(resetErrorMessage(resetError));
        return;
      }
      accessResetDoneRef.current = userId;
      clearReplaceIntent(userId);
      replaceIntentRef.current = null;
      setJoinResetOpen(false);
      setJoinResetBusy(false);
      startAutoCreate(userId);
    })();
  }, [
    authUserId,
    callAccessReset,
    joinResetBusy,
    ports.workspaceAccess,
    startAutoCreate,
    storeState
  ]);

  let ownerGate: ReactNode = null;
  const ownerWarning = ownerView.status === "ready" ? ownerView.warning : null;
  const ownerViewMatchesUser =
    ownerView.status === "idle" ? authUserId === null : ownerView.userId === authUserId;
  /** A retry, or another account, starts the slow-gate clock again. */
  const gateResetKey = `${ownerUserId ?? "no-account"}:${admissionAttempt}`;
  if (authUserId !== null && history === null) {
    if (!ownerViewMatchesUser) {
      ownerGate = <OwnerLoading slowMs={gateSlowMs} resetKey={gateResetKey} email={accountEmail} />;
    } else if (storeState.status === "error") {
      ownerGate = <OwnerUnavailable message={storeState.message} email={accountEmail} />;
    } else if (ownerView.status === "idle" || ownerView.status === "loading") {
      ownerGate = <OwnerLoading slowMs={gateSlowMs} resetKey={gateResetKey} email={accountEmail} />;
    } else if (ownerView.status === "unavailable") {
      ownerGate = <OwnerUnavailable message={ownerView.message} email={accountEmail} />;
    } else if (ownerView.status === "corrupt") {
      ownerGate = (
        <OwnerCorrupt
          message={ownerView.message}
          onStartOver={startOver}
          busy={busy}
          email={accountEmail}
          error={actionError}
        />
      );
    } else if (ownerView.status === "legacy") {
      ownerGate = (
        <LegacyOwnerReset
          onReset={resetLegacy}
          busy={busy}
          email={accountEmail}
          error={actionError}
        />
      );
    } else if (ownerView.status === "onboarding") {
      ownerGate = (
        <Onboarding
          mode={ownerView.mode}
          onCreated={create}
          onRestored={restore}
          onLink={startLinking}
          onReset={ports.workspaceAccess === undefined ? undefined : openJoinReset}
          recoveryOpen={recoveryOpen}
          busy={busy}
          error={actionError}
          email={accountEmail}
          devices={ownerView.devices}
        />
      );
    } else if (ownerView.status === "workspace-checking") {
      ownerGate = (
        <WorkspaceGate
          view={{ status: "checking" }}
          onRetryCheck={() => void refreshWorkspace(ownerView.userId)}
          onTryAgain={() => {}}
          onDelete={() => {}}
        />
      );
    } else if (ownerView.status === "workspace-check-error") {
      ownerGate = (
        <WorkspaceGate
          view={{ status: "check-error", expired: ownerView.expired }}
          busy={busy}
          onRetryCheck={() => void refreshWorkspace(ownerView.userId)}
          onSignOut={handleExpiredSignOut}
          onTryAgain={() => {}}
          onDelete={() => {}}
        />
      );
    } else if (ownerView.status === "workspace-setup-incomplete") {
      ownerGate = (
        <WorkspaceGate
          view={{ status: "setup-incomplete", hasLocalPending: ownerView.hasLocalPending }}
          busy={busy}
          error={actionError}
          onRetryCheck={() => void refreshWorkspace(ownerView.userId)}
          onTryAgain={() => void resumeSetupIncomplete(ownerView.userId)}
          onDelete={() => void deleteWorkspace(ownerView.userId)}
        />
      );
    } else if (ownerView.status === "workspace-resetting") {
      ownerGate = (
        <WorkspaceGate
          view={{ status: "resetting", retryable: ownerView.retryable }}
          busy={busy}
          error={actionError}
          onRetryCheck={() => void refreshWorkspace(ownerView.userId)}
          onTryAgain={() => void finishReset(ownerView.userId)}
          onDelete={() => {}}
        />
      );
    } else if (ownerView.status === "workspace-reset-claim") {
      ownerGate = (
        <WorkspaceGate
          view={{ status: "reset-create-failed" }}
          busy={busy}
          error={null}
          onRetryCheck={() => {}}
          onTryAgain={create}
          onDelete={() => {}}
        />
      );
    } else if (ownerView.status === "workspace-pending") {
      ownerGate = (
        <GateCard
          title="Couldn't finish setup. Try again."
          body="Your secret is safe on this device. Try again to finish setting up."
          email={accountEmail}
          error={actionError}
          action={
            <div className="flex w-full flex-wrap items-center gap-2">
              <M1Button
                type="button"
                variant="primary"
                size="lg"
                onClick={() => void resumeWorkspaceCreate(ownerView)}
                disabled={busy}
              >
                Try again
              </M1Button>
              <M1Button
                type="button"
                variant="ghost"
                size="lg"
                className="!text-m1-danger"
                onClick={() => void deleteWorkspace(ownerView.userId)}
                disabled={busy}
              >
                Delete and start again
              </M1Button>
            </div>
          }
        />
      );
    } else if (ownerView.status === "linking") {
      ownerGate =
        !relayReady() || relayConfigError !== null ? (
          <GateCard
            title="Device linking is unavailable"
            body={relayConfigError ?? "Device linking isn't available in this version."}
            email={accountEmail}
            action={
              <M1Button type="button" variant="secondary" size="lg" onClick={returnFromRelink}>
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                Back
              </M1Button>
            }
          />
        ) : (
          <GateSurface
            testId="m1-link-overlay"
            className="fixed inset-0 z-50 overflow-y-auto bg-m1-canvas px-3 pt-[calc(var(--m1-safe-t)+12px)] pb-[calc(var(--m1-safe-b)+12px)] text-m1-ink sm:px-6 sm:pt-[calc(var(--m1-safe-t)+24px)] sm:pb-[calc(var(--m1-safe-b)+24px)]"
          >
            <LinkDeviceScreen
              client={linkClient}
              scanCapable={ports.linkScanCapable}
              onLinked={linkAccount}
              onCancel={returnFromRelink}
              onUseRecoveryKey={() => {
                setRecoveryOpen(true);
                returnFromRelink();
              }}
            />
          </GateSurface>
        );
    } else if (ownerView.status === "reveal") {
      ownerGate = (
        <RecoveryKeyReveal
          recoveryKey={ownerView.recoveryKey}
          envelopeSaved={ownerView.envelopeSaved}
          envelopeError={ownerView.envelopeError}
          envelopeWarning={ownerView.envelopeWarning}
          onRetryEnvelope={retryEnvelope}
          onConfirm={acknowledge}
          busy={busy}
          error={actionError}
          save={saveRecoveryKey}
        />
      );
    } else if (ownerView.status === "needs-confirmation") {
      ownerGate = (
        <RecoveryKeyNeedsConfirmation
          onConfirm={acknowledge}
          onStartOver={startOver}
          busy={busy}
          email={accountEmail}
          error={actionError}
        />
      );
    } else if (runtimeError !== null) {
      ownerGate = (
        <GateCard
          title="History unavailable"
          body={runtimeError}
          detail="You can't send messages until Cottage can save them on this device."
          warning={ownerWarning}
          email={accountEmail}
          action={
            <M1Button
              type="button"
              variant="secondary"
              size="lg"
              onClick={() => window.location.reload()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Reload
            </M1Button>
          }
        />
      );
    } else if (runtime === null || historyState.status === "loading") {
      ownerGate = (
        <HistoryOpening
          warning={ownerWarning}
          slowMs={gateSlowMs}
          resetKey={gateResetKey}
          email={accountEmail}
        />
      );
    } else {
      ownerGate = (
        <GateCard
          title="Your threads can't load right now"
          body={historyState.error ?? "The local conversation database could not be opened."}
          detail="You can't send messages until your threads load."
          warning={ownerWarning}
          email={accountEmail}
          action={
            <M1Button
              type="button"
              variant="secondary"
              size="lg"
              onClick={() => window.location.reload()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Reload
            </M1Button>
          }
        />
      );
    }
  }

  // A removed device outranks every other gate: its runtime is local-only, so
  // history may be readable, but the shell must not present the chat as if
  // sync were merely waiting.
  if (removedDevice !== null && ownerView.status === "ready") {
    ownerGate = (
      <RemovedDeviceScreen
        email={accountEmail}
        busy={busy}
        error={actionError}
        onDeleteLocalData={deleteLocalData}
        onRelink={relinkDevice}
        save={(file) => filePort.save(file)}
      />
    );
  }

  const addDeviceOverlay =
    addDeviceOpen && addDeviceReady && ownerView.status === "ready" ? (
      <div
        data-m1-app
        role="dialog"
        aria-modal="true"
        aria-labelledby="m1-add-device-title"
        className="fixed inset-0 z-[60] overflow-y-auto bg-m1-canvas px-3 pt-[calc(var(--m1-safe-t)+12px)] pb-[calc(var(--m1-safe-b)+12px)] text-m1-ink sm:px-6 sm:pt-[calc(var(--m1-safe-t)+24px)] sm:pb-[calc(var(--m1-safe-b)+24px)]"
        data-testid="m1-add-device-overlay"
      >
        <AddDeviceScreen
          accountSecret={ownerView.accountSecret}
          client={linkClient}
          devices={device.verification?.validDeviceIds ?? []}
          devicesReady={device.status === "ready" && device.verification !== null}
          localDeviceId={device.localDeviceId}
          {...(activeRuntime === null
            ? {}
            : {
                onRevokeDevice: (deviceId: string) =>
                  revokeDeviceRow({ evolu: activeRuntime.evolu, deviceId })
              })}
          onClose={() => setAddDeviceOpen(false)}
          scanCapable={ports.linkScanCapable}
        />
      </div>
    ) : null;

  return (
    <M1ExportSourceContext.Provider value={exportSource}>
      <M1Chat
        auth={authPort}
        file={filePort}
        billing={billingPort}
        feedback={feedbackPort}
        feedbackPlatform={platform.realm === "unsupported" ? "web" : platform.realm}
        storePlatform={storePlatform}
        agent={agent}
        nativeSignIn={nativeSignIn}
        nativePassword={nativePassword}
        nativeOAuth={nativeOAuth}
        connect={connect}
        streamChat={streamChat}
        storage={digestStorage}
        conversationStorage={null}
        onAuthChange={handleAuthChange}
        ownerGate={ownerGate}
        history={history}
        folderPicker={folderPicker}
        workspace={workspacePort}
        workspaceOpen={workspaceOpen}
        accountNotice={ownerView.status === "ready" && !workspaceReset ? ownerView.warning : null}
        deviceNotice={workspaceReset ? null : deviceNotice}
        certificateNotice={workspaceReset ? null : certificateNotice}
        connectivity={
          workspaceReset || connectivityLine === null
            ? null
            : {
                label: connectivityLine.label,
                detail: connectivityLine.detail,
                tone: connectivityLine.tone
              }
        }
        admission={workspaceReset ? null : admissionLink}
        offline={workspaceReset ? false : connectivity.status === "offline"}
        linkedWorkspace={ownerView.status === "ready" && !workspaceReset ? ownerView.linked : false}
        readOnly={workspaceReset}
        onSignOutAndClear={workspaceReset ? openResetSignOut : undefined}
        onRetrySync={!workspaceReset && syncNeedsRetry ? retrySync : undefined}
        onRelinkDevice={workspaceReset ? undefined : relinkDevice}
        onUseThisDevice={
          !workspaceReset && replaceRequired && !(ownerView.status === "ready" && ownerView.linked)
            ? () => openSyncDialog(null)
            : undefined
        }
        offlineSession={offlineSession}
        cacheSecret={cacheSecret}
        control={controlForChat}
        localDeviceId={device.localDeviceId}
      />
      {addDeviceOverlay}
      {syncDialogOpen && syncRegistrationReady ? (
        <SyncRegistrationDialog
          busy={busy}
          onCancel={() => setSyncDialogOpen(false)}
          onConfirm={() => {
            setSyncDialogOpen(false);
            replaceRelayRegistration();
          }}
        />
      ) : null}
      {joinResetOpen ? (
        <WorkspaceResetDialog
          busy={joinResetBusy}
          error={joinResetError}
          onCancel={() => {
            if (joinResetBusy) return;
            setJoinResetOpen(false);
            setJoinResetError(null);
          }}
          onConfirm={confirmJoinReset}
        />
      ) : null}
      {resetConfirmOpen && workspaceReset ? (
        <SignOutAndClearDialog
          busy={busy || resetClearing}
          error={resetClearError}
          onCancel={() => {
            if (busy || resetClearing) return;
            setResetConfirmOpen(false);
            setResetClearError(null);
          }}
          onConfirm={handleResetSignOut}
        />
      ) : null}
    </M1ExportSourceContext.Provider>
  );
}
