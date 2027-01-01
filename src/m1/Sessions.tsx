import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from "react";
import { AlertTriangle, ArrowLeft, ChevronDown, RefreshCw } from "lucide-react";
import { AuthPageLayout } from "@/components/AuthPageLayout";
import { betterAuthClient } from "@/adapters/better-auth/http";
import { createWebDevicesClient } from "@/adapters/web/devices";
import {
  sessionsClient,
  type SessionSummary,
  type SessionsErrorKind,
  type SessionsPort
} from "@/adapters/better-auth/sessions";
import type { DevicesErrorKind, DeviceSummary } from "@/ports/devices";
import type { AuthPort } from "@/ports/auth";
import { cn } from "@/utils/utils";
import {
  listLocalDeviceTable,
  shortDeviceId,
  type DeviceTableEntry,
  type DeviceTableRead
} from "./device";
import {
  mergeRegistryDevices,
  type DeviceRegistryPort,
  type RegistryDeviceRow
} from "./deviceRegistry";
import {
  webDeviceEnforcement,
  type DeviceEnforcementPort,
  type DeviceEnforcementRead
} from "./deviceEnforcement";
import { createDeviceRemovalPort, type DeviceRemovalPort } from "./deviceRemoval";
import { DeviceIcon } from "./DeviceIcon";
import { deviceFormFactorFor } from "./deviceFormFactor";
import { M1AuthGate } from "./M1AuthGate";
import { M1Button } from "./ui/M1Button";
import { describeSessionDevice, formatSessionDate, sortSessions } from "./sessionsDisplay";
import { useM1Auth } from "./useM1Auth";

/** Reads the account's synced device table, which is display metadata only. */
export interface DeviceTablePort {
  /** Account-scoped: a port must never read another account's device rows. */
  list(input: { readonly userId: string }): Promise<DeviceTableRead>;
}

const localDeviceTable: DeviceTablePort = { list: ({ userId }) => listLocalDeviceTable(userId) };
const localDeviceRemoval: DeviceRemovalPort = createDeviceRemovalPort();
const webDeviceRegistry: DeviceRegistryPort = { list: () => createWebDevicesClient().list() };

export type SessionsProps = {
  /** Injection point for tests; defaults to the app's same-origin client. */
  auth?: AuthPort;
  /** Injection point for tests; defaults to the same-origin sessions client. */
  sessions?: SessionsPort;
  /**
   * The server device registry: the authority for which devices exist and
   * whether one is removed. Defaults to the same-origin `GET /api/devices`.
   */
  devices?: DeviceRegistryPort;
  /** Labels and cached activity only; never existence or revocation. */
  deviceCache?: DeviceTablePort;
  /** Server removal plus the local display cache; defaults to the web client. */
  removal?: DeviceRemovalPort;
  /** Certificate policy for the removal copy; defaults to a fresh mint. */
  enforcement?: DeviceEnforcementPort;
  /** Test seam; production waits `SLOW_LOAD_MS` before admitting a stall. */
  slowLoadMs?: number;
  /**
   * Renders the management body inside another surface (the Settings Devices
   * tab). The page chrome is the host's: no `AuthPageLayout`, no Back link, no
   * document title, no focus grab on mount, and no full-page auth gate. Auth
   * and every revocation path still resolve here; only their presentation is
   * the host's.
   */
  embedded?: boolean;
  /**
   * Embedded only: the current row was revoked, so the host must close the
   * surface instead of loading the home page over it. Standalone `/sessions`
   * keeps its own redirect and ignores this.
   */
  onCurrentSessionRevoked?: () => void;
  /**
   * Draws the cookie-session group. The Settings Devices tab manages devices
   * only, so it passes `false`: no sessions heading, list, sign-out-all, load
   * line or alert, and no session read. The runbook goes with it, because half
   * of what it promises is signing out the other sessions. Standalone
   * `/sessions` keeps the default.
   */
  showSessions?: boolean;
};

/**
 * A slow IndexedDB or Evolu open is indistinguishable from an empty account
 * until the read settles. Past this, the screen says it is still waiting.
 * The owner gate (`GATE_SLOW_MS` in `M1App`) uses the same threshold.
 */
const SLOW_LOAD_MS = 10_000;

/**
 * The one section-heading style. Standalone `/sessions` is a page and uses the
 * `title` step; the Settings tab is the documented 22/15/13 scale, so its own
 * groups sit at the 15 px `body` step. One role, one size, decided once here.
 */
const PAGE_SECTION_HEADING = "text-m1-title font-semibold text-m1-ink";
const EMBEDDED_SECTION_HEADING = "text-m1-body font-semibold text-m1-ink";

/**
 * The line that opens a collapsed explanation.
 *
 * The hit area is a pseudo-element rather than a taller row: the row is a text
 * disclosure under a heading, and adding height there would read as a gap that
 * belongs to the section. The halo is sized (44px tall, centred) rather than
 * inset by a fixed amount, because the row's height follows the type scale:
 * this line is 20px on Settings and 22px on the devices page, and a fixed inset
 * gives one of them 42px.
 */
const DISCLOSURE =
  "relative flex cursor-pointer list-none items-center gap-2 text-m1-xs font-medium leading-5 text-m1-signal-text transition-colors duration-120 ease-m1-out after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-[''] hover:underline hover:underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text [&::-webkit-details-marker]:hidden";

/** The same line when its label is already a heading. */
const DISCLOSURE_ROW =
  "relative flex cursor-pointer list-none items-center gap-2 after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text [&::-webkit-details-marker]:hidden";

/**
 * What removing a device actually does.
 *
 * `DELETE /api/devices/:deviceId` deletes that device's sign-in sessions, so the
 * copy must not claim the device stays signed in. The device table is still
 * attribution and detection rather than access control before enforcement: the
 * relay never reads `revokedAt`, so a device that holds the Account Secret can
 * sign in and keep syncing. Once the certificate response says `enforced`,
 * removal stops the credential, so the enforced copy names only the residuals
 * that remain (the frozen contract copy).
 */
const DEVICE_REMOVAL_EFFECT =
  "Removing a device signs it out and lists it as removed. It keeps the threads it already downloaded and can still work until you delete Cottage's data on that device.";

const DEVICE_REMOVAL_EFFECT_ENFORCED =
  "Removing a device stops it working and sending. It keeps the threads already downloaded on it. It doesn't change your recovery key or the saved key on this device, so anyone who has either can still open your account on a new device.";

const DEVICE_REMOVAL_SCOPE =
  "This list comes from your account's device list, so a removal made on another device appears here too.";

type DeviceRegistryState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly devices: readonly DeviceSummary[] }
  | { readonly status: "unavailable"; readonly kind: DevicesErrorKind };

type DeviceCacheState = {
  readonly status: "idle" | "loading" | "ready" | "unavailable";
  readonly entries: readonly DeviceTableEntry[] | null;
  readonly localDeviceId: string | null;
};

const ERROR_COPY: Record<SessionsErrorKind, string> = {
  unauthenticated: "Your session expired. Sign in again.",
  forbidden: "This request was blocked. Refresh the page and try again.",
  "rate-limited": "Too many requests. Wait a moment and try again.",
  network: "Could not reach the session service. Check your connection and try again.",
  server: "The session service is unavailable. Try again.",
  unknown: "Could not complete that request. Try again."
};

/** Fixed copy for a failed device removal. Backend text never reaches the DOM. */
const DEVICE_ERROR_COPY: Record<DevicesErrorKind, string> = {
  "device-revoked": "That device was already removed.",
  "current-device": "That is the device you are using. Sign out instead.",
  "device-owner-mismatch": "That device is registered to a different account.",
  "owner-not-registered": "This account does not own the device list.",
  unauthenticated: "Your session expired. Sign in again.",
  forbidden: "This request was blocked. Refresh the page and try again.",
  "rate-limited": "Too many requests. Wait a moment and try again.",
  network: "Could not reach the device service. Check your connection and try again.",
  server: "The device service is unavailable. Try again.",
  unknown: "Could not complete that request. Try again."
};

type DeviceEnforcementState =
  | { readonly status: "idle" | "loading"; readonly read: DeviceEnforcementRead }
  | { readonly status: "ready"; readonly read: DeviceEnforcementRead };

const NOT_ENFORCED: DeviceEnforcementRead = { enforced: false, revoked: false };

type RemovalNotice =
  | { readonly kind: "removed"; readonly complete: boolean; readonly pending: readonly string[] }
  | { readonly kind: "already-removed" };

type SessionsNotice = { readonly kind: "signed-out"; readonly count: number };

/**
 * Why rotating the recovery key is not containment. A device that already holds
 * the Account Secret can unwrap any future envelope for the same account, so
 * only a new account with a new secret actually excludes it. The runbook says
 * that where the user is making the decision, not in a footnote.
 */
const RUNBOOK_RESIDUAL =
  "Changing your recovery key won't lock this device out, because the device still has the saved key for your account. Only a brand-new account will.";

/**
 * The runbook's promise must match the relay, not the button. Before every
 * relay enforces the certificate, removal records the device and signs out its
 * sessions; a device that still holds the Account Secret can keep syncing.
 */
const RUNBOOK_EFFECT =
  "Remove it and sign out every other session. That records the removal and makes the others sign in again, but it does not stop this device working until you delete Cottage's data on that device.";

const RUNBOOK_EFFECT_ENFORCED =
  "Remove it and sign out every other session. That stops this device saving to your account and makes the others sign in again.";

/**
 * Which request failed. A revoke that fails and a list that fails are the same
 * kind, but the alert has to say which of the two did not happen.
 */
type SessionsError = {
  readonly kind: SessionsErrorKind;
  readonly action: "load" | "revoke";
};

/**
 * True once `active` has been true for longer than `delayMs`. `resetKey`
 * restarts the clock: a retry keeps the screen mounted, so without a key the
 * new attempt would inherit the previous attempt's stall and announce it the
 * instant it starts. The owner gate uses the same shape in `M1App`.
 */
function useStalledLoad(active: boolean, resetKey: string | number, delayMs: number): boolean {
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
 * The way out of a load that has stopped making progress.
 *
 * It is a `status` region, so the admission is announced rather than silently
 * appearing, and it names what has not happened instead of leaving a skeleton
 * or an empty list as the only signal.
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

function isSignedIn(status: string): boolean {
  return status === "signed-in" || status === "unentitled";
}

function leaveForHome(): void {
  if (typeof window === "undefined") return;
  try {
    window.location.assign("/");
  } catch {
    // A test or sandbox may not implement navigation. The signed-out gate is
    // already rendered, so the user is not left on stale session rows.
  }
}

function BackLink() {
  return (
    <a
      href="/"
      className="relative inline-flex min-h-7 items-center gap-1.5 rounded-m1-xs text-m1-xs font-medium text-m1-ink-3 transition-colors duration-120 ease-m1-out after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:text-m1-ink"
    >
      <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
      Back
    </a>
  );
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])"
].join(",");

function focusableWithin(container: HTMLElement | null): HTMLElement[] {
  if (container === null) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => {
      if (element.getAttribute("aria-hidden") === "true") return false;
      if (typeof element.hasAttribute === "function" && element.hasAttribute("hidden")) {
        return false;
      }
      // A browser reports zero client rects for a CSS-hidden control; test
      // mocks do not implement the method, so they stay focusable.
      if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
        return false;
      }
      return true;
    }
  );
}

/**
 * Keeps Tab inside one inline confirmation.
 *
 * `indexOf` returns -1 both when focus is outside the region and when it is on
 * the region itself (the container is `tabIndex={-1}` and takes focus from a
 * click or from the no-enabled-control fallback). Both cases must wrap, or Tab
 * would leave the dialog from there.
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

function SessionRow({
  session,
  confirming,
  busy,
  inert,
  onRequestRevoke,
  onCancel,
  onConfirm
}: {
  session: SessionSummary;
  confirming: boolean;
  busy: boolean;
  /** True while another row's confirmation is open. */
  inert: boolean;
  onRequestRevoke(): void;
  onCancel(): void;
  onConfirm(): void;
}) {
  const device = describeSessionDevice(session);
  const revokeLabel = `Sign out this device: ${device}`;
  const dialogLabel = `Sign out this device: ${device}?`;
  const confirmLabel = `Confirm sign out on ${device}`;
  const cancelLabel = `Cancel signing out ${device}`;
  const descriptionId = useId();
  const rowRef = useRef<HTMLLIElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreTriggerRef = useRef(false);

  // The trigger is unmounted while the confirmation is open, so returning focus
  // to it is a second step. Only this row's own close paths set the flag: a row
  // whose confirmation was closed because another row opened one must not pull
  // focus out of that new dialog.
  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    if (!restoreTriggerRef.current) return;
    restoreTriggerRef.current = false;
    triggerRef.current?.focus();
  }, [confirming]);

  // React 18 does not render `inert`, so the rows behind an open confirmation
  // are made inert on the host node. That is what makes `aria-modal` true for
  // the list: the background rows are neither focusable nor clickable.
  useEffect(() => {
    const row = rowRef.current;
    if (row === null) return;
    (row as HTMLLIElement & { inert: boolean }).inert = inert;
  }, [inert]);

  function closeConfirmation(): void {
    restoreTriggerRef.current = true;
    onCancel();
  }

  /**
   * The confirmation stays inline, so the trap is scoped to its own region
   * instead of the document. Escape is consumed here so a surface that embeds
   * this page cannot also act on it; the standalone Devices page has no global
   * Escape handler of its own.
   */
  function handleConfirmKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) closeConfirmation();
      return;
    }

    trapTabKey(event, confirmRef.current);
  }

  return (
    <li
      ref={rowRef}
      data-testid="sessions-row"
      data-session-id={session.id}
      className={cn(
        "flex min-h-[4.5rem] flex-col justify-center border-b border-m1-line py-3",
        confirming && "-mx-3 rounded-m1-md border-b-transparent bg-m1-danger-soft px-3 py-3"
      )}
    >
      <div className="flex items-start gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-m1-surface-2 text-m1-ink-3">
          <DeviceIcon
            formFactor={deviceFormFactorFor({ label: device, userAgent: session.userAgent })}
            className="h-4 w-4"
          />
        </span>

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <p data-testid="sessions-device" className="min-w-0 text-m1-body font-medium">
            {device}
          </p>
          {session.current ? (
            <span
              data-testid="sessions-current"
              className="shrink-0 whitespace-nowrap rounded-m1-sm bg-m1-verify-soft px-2 py-1 text-m1-xs font-semibold leading-5 text-m1-verify"
            >
              This device
            </span>
          ) : null}
        </div>

        {confirming ? null : (
          <M1Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="sm"
            className="relative shrink-0 px-2 !text-m1-xs font-medium text-m1-ink-3 after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:text-m1-danger"
            onClick={onRequestRevoke}
            disabled={busy}
            aria-label={revokeLabel}
          >
            Sign out
          </M1Button>
        )}
      </div>

      {/* The facts sit under the whole row rather than in the name column: at
          320px that column is too narrow for one date, so the label and its
          value would split across lines. Full width keeps each date atomic. */}
      <div className="mt-0.5 min-w-0 pl-11">
        <p data-testid="sessions-ip" className="truncate text-m1-xs leading-5 text-m1-ink-3">
          {session.ipAddress ?? "Unknown location"}
        </p>

        <p
          data-testid="sessions-meta"
          className="m1-tabular flex flex-wrap items-baseline gap-x-3 text-m1-xs leading-5 text-m1-ink-3"
        >
          <span className="whitespace-nowrap">
            Signed in{" "}
            <time dateTime={session.createdAt ?? undefined}>
              {formatSessionDate(session.createdAt)}
            </time>
          </span>
          <span className="whitespace-nowrap">
            Expires{" "}
            <time dateTime={session.expiresAt ?? undefined}>
              {formatSessionDate(session.expiresAt)}
            </time>
          </span>
        </p>
      </div>

      {confirming ? (
        <div
          ref={confirmRef}
          role="alertdialog"
          aria-modal="true"
          aria-label={dialogLabel}
          aria-describedby={descriptionId}
          tabIndex={-1}
          onKeyDown={handleConfirmKeyDown}
          className="flex flex-col gap-3 pt-2 sm:flex-row sm:items-end sm:justify-between"
        >
          <p id={descriptionId} className="text-m1-sm leading-[1.125rem] text-m1-ink">
            {session.current
              ? "Sign this device out? You'll be signed out on this device."
              : "Sign this device out? It will need to sign in again."}
          </p>
          <div className="flex shrink-0 items-center gap-2 self-end">
            <M1Button
              ref={cancelRef}
              type="button"
              variant="ghost"
              size="sm"
              className="relative px-2 !text-m1-sm text-m1-ink-3 after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
              onClick={closeConfirmation}
              disabled={busy}
              aria-label={cancelLabel}
            >
              Cancel
            </M1Button>
            <M1Button
              type="button"
              variant="danger"
              size="sm"
              className="relative px-3 !text-m1-sm after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
              onClick={() => {
                // A failed revoke closes the confirmation through the parent;
                // the flag returns focus to the trigger when the row survives.
                restoreTriggerRef.current = true;
                onConfirm();
              }}
              disabled={busy}
              aria-label={confirmLabel}
            >
              {busy ? <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
              Sign out
            </M1Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function removalNoticeCopy(notice: RemovalNotice, effect: string): string {
  if (notice.kind === "already-removed") return "That device was already removed.";
  // Pending service names are server text on a fixed-copy screen. Say that
  // confirmation is incomplete without echoing what the backend called things.
  if (!notice.complete) {
    return "Removed. Some devices haven't confirmed yet; refresh to check.";
  }
  return `Device removed. ${effect}`;
}

/** The last four characters name a device without reading out a public key. */
function deviceEnding(deviceId: string): string {
  return deviceId.length <= 4 ? deviceId : deviceId.slice(-4);
}

/** One line under the row's name; the full consequence is in the section intro. */
function removeConfirmCopy(name: string, enforced: boolean): string {
  return enforced
    ? `Remove ${name}? It stops saving to your account and sending; chats already downloaded stay on it.`
    : `Remove ${name}? Its sessions are deleted, but it can keep working until you delete Cottage's data on that device.`;
}

function ActiveDeviceRow({
  entry,
  grouped,
  enforced,
  confirming,
  runbook,
  busy,
  inert,
  canRemove,
  canRunbook,
  runbookBody,
  onRequestRemove,
  onCancel,
  onConfirm,
  onRunbook,
  onRunbookCancel,
  onRunbookConfirm
}: {
  entry: RegistryDeviceRow;
  /**
   * The host draws these rows as one settings panel, so the panel owns the
   * inset and the last row leaves the frame to close itself.
   */
  grouped?: boolean;
  /** True when removal actually stops the credential. */
  enforced: boolean;
  confirming: boolean;
  runbook: boolean;
  busy: boolean;
  /** True while another row's confirmation is open. */
  inert: boolean;
  canRemove: boolean;
  /**
   * The runbook signs out every other session as well as removing the device.
   * On a devices-only surface those sessions are neither read nor listed, so
   * the action is not offered rather than promising a half it cannot run.
   */
  canRunbook: boolean;
  /** The enforcement-aware runbook promise, owned by the page. */
  runbookBody: string;
  onRequestRemove(): void;
  onCancel(): void;
  onConfirm(): void;
  onRunbook(): void;
  onRunbookCancel(): void;
  onRunbookConfirm(): void;
}) {
  const label = entry.label?.trim() ? entry.label.trim() : "Unnamed device";
  const short = shortDeviceId(entry.deviceId);
  const ending = deviceEnding(entry.deviceId);
  const descriptionId = useId();
  const runbookLabel = `If you don't recognize ${label}`;
  const rowRef = useRef<HTMLLIElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreTriggerRef = useRef(false);

  // Same focus contract as a session row: the trigger unmounts while the
  // confirmation is open, so returning to it is a second step. Only this row's
  // own close paths set the flag.
  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    if (!restoreTriggerRef.current) return;
    restoreTriggerRef.current = false;
    triggerRef.current?.focus();
  }, [confirming]);

  // A confirmation with `aria-modal` must actually make the background inert.
  useEffect(() => {
    const row = rowRef.current;
    if (row === null) return;
    (row as HTMLLIElement & { inert: boolean }).inert = inert;
  }, [inert]);

  function closeConfirmation(): void {
    restoreTriggerRef.current = true;
    onCancel();
  }

  function handleConfirmKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) closeConfirmation();
      return;
    }
    trapTabKey(event, confirmRef.current);
  }

  return (
    <li
      ref={rowRef}
      data-testid="sessions-active-device"
      data-device-id={entry.deviceId}
      className={cn(
        "flex min-h-[3.5rem] flex-col justify-center border-b border-m1-line py-3",
        grouped && "px-4 py-4 last:border-b-0",
        confirming &&
          (grouped
            ? "border-b-transparent bg-m1-danger-soft"
            : "-mx-3 rounded-m1-md border-b-transparent bg-m1-danger-soft px-3 py-3")
      )}
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-m1-surface-2 text-m1-ink-3">
          <DeviceIcon
            formFactor={deviceFormFactorFor({ label, platform: entry.platform })}
            className="h-4 w-4"
          />
        </span>

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <p className="truncate text-m1-body font-medium text-m1-ink">{label}</p>
            {entry.local ? (
              <span className="shrink-0 whitespace-nowrap rounded-m1-sm bg-m1-verify-soft px-2 py-1 text-m1-xs font-semibold leading-5 text-m1-verify">
                This device
              </span>
            ) : null}
          </div>
          <p className="m1-mono truncate text-m1-xs leading-5 text-m1-ink-3">{short}</p>
          {entry.addedAt !== null ? (
            <p
              data-testid="sessions-active-device-meta"
              className="m1-tabular flex flex-wrap items-baseline gap-x-3 text-m1-xs leading-5 text-m1-ink-3"
            >
              <span>
                Added <time dateTime={entry.addedAt}>{formatSessionDate(entry.addedAt)}</time>
              </span>
            </p>
          ) : null}
        </div>

        {canRemove && !confirming && !runbook ? (
          // Below sm the actions take their own full-width line. Two nowrap
          // buttons beside the name pushed Remove off a 320px screen and left
          // the metadata in a six-line column at 390. At the narrowest phone
          // each action gets its own full-width line, so even a longer label
          // cannot push a control past the viewport; from 360px the group
          // returns to one row.
          <div
            data-testid="sessions-device-actions"
            className="flex basis-full flex-col items-stretch gap-1 m1-compact:flex-row m1-compact:flex-wrap m1-compact:items-center m1-compact:justify-end sm:basis-auto sm:shrink-0"
          >
            {canRunbook ? (
              <M1Button
                type="button"
                variant="ghost"
                size="sm"
                className="relative w-full justify-center px-2 !text-m1-xs font-medium text-m1-ink-3 after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:text-m1-ink m1-compact:w-auto"
                onClick={onRunbook}
                disabled={busy}
                aria-label={`I don't recognize device ending ${ending}`}
              >
                <span className="sm:hidden">Not mine?</span>
                <span className="hidden sm:inline">I don&apos;t recognize this</span>
              </M1Button>
            ) : null}
            <M1Button
              ref={triggerRef}
              type="button"
              variant="ghost"
              size="sm"
              className="relative w-full shrink-0 justify-center px-2 !text-m1-xs font-medium text-m1-ink-3 after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:text-m1-danger m1-compact:w-auto"
              onClick={onRequestRemove}
              disabled={busy}
              aria-label={`Remove device ending ${ending}`}
            >
              Remove
            </M1Button>
          </div>
        ) : null}
      </div>

      {confirming ? (
        <div
          ref={confirmRef}
          role="alertdialog"
          aria-modal="true"
          aria-label={`Remove device ending ${ending}?`}
          aria-describedby={descriptionId}
          tabIndex={-1}
          onKeyDown={handleConfirmKeyDown}
          className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"
        >
          <p id={descriptionId} className="text-m1-sm leading-[1.125rem] text-m1-ink">
            {removeConfirmCopy(label, enforced)}
          </p>
          <div className="flex shrink-0 items-center gap-2 self-end">
            <M1Button
              ref={cancelRef}
              type="button"
              variant="ghost"
              size="sm"
              className="relative px-2 !text-m1-sm text-m1-ink-3 after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
              onClick={closeConfirmation}
              disabled={busy}
              aria-label={`Cancel removing device ending ${ending}`}
            >
              Cancel
            </M1Button>
            <M1Button
              type="button"
              variant="danger"
              size="sm"
              className="relative px-3 !text-m1-sm after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
              onClick={() => {
                restoreTriggerRef.current = true;
                onConfirm();
              }}
              disabled={busy}
              aria-label={`Confirm removing device ending ${ending}`}
            >
              {busy ? <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
              Remove
            </M1Button>
          </div>
        </div>
      ) : null}

      {runbook ? (
        <div
          role="dialog"
          aria-label={runbookLabel}
          data-testid="sessions-runbook"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            if (!busy) onRunbookCancel();
          }}
          className="mt-2 flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface p-3"
        >
          <div className="flex flex-col gap-1">
            <p className="text-m1-sm font-semibold text-m1-ink">{runbookLabel}</p>
            <p className="text-m1-sm leading-5 text-m1-ink-2">{runbookBody}</p>
            <p className="text-m1-xs leading-5 text-m1-ink-2">{RUNBOOK_RESIDUAL}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <M1Button
              type="button"
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={onRunbookConfirm}
              data-testid="sessions-runbook-confirm"
            >
              Remove and sign out everywhere else
            </M1Button>
            <M1Button
              autoFocus
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={onRunbookCancel}
            >
              Cancel
            </M1Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function RemovedDeviceRow({ entry }: { entry: RegistryDeviceRow }) {
  return (
    <li
      data-testid="sessions-removed-device"
      data-device-id={entry.deviceId}
      data-state={entry.state}
      className="flex min-h-[3.5rem] items-center gap-3 border-b border-m1-line py-3"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-m1-surface-2 text-m1-ink-3">
        <DeviceIcon
          formFactor={deviceFormFactorFor({ label: entry.label, platform: entry.platform })}
          className="h-4 w-4"
        />
      </span>

      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {entry.label !== null ? (
            <p className="min-w-0 truncate text-m1-body font-medium text-m1-ink-2">{entry.label}</p>
          ) : null}
          <span
            data-testid="sessions-removed-device-state"
            className="shrink-0 whitespace-nowrap rounded-m1-sm border border-m1-line-strong px-2 py-1 text-m1-xs font-semibold leading-5 text-m1-ink-3"
          >
            Removed
          </span>
          {entry.local ? (
            <span className="shrink-0 whitespace-nowrap rounded-m1-sm bg-m1-surface-2 px-2 py-1 text-m1-xs font-semibold leading-5 text-m1-ink-3">
              This device
            </span>
          ) : null}
        </div>

        <p
          data-testid="sessions-removed-device-id"
          className={cn(
            "m1-mono truncate font-medium text-m1-ink-2",
            entry.label === null ? "text-m1-body" : "text-m1-xs leading-5"
          )}
        >
          {shortDeviceId(entry.deviceId)}
        </p>

        <p
          data-testid="sessions-removed-device-meta"
          className="m1-tabular text-m1-xs leading-5 text-m1-ink-3"
        >
          Removal recorded{" "}
          <time dateTime={entry.revokedAt ?? undefined}>{formatSessionDate(entry.revokedAt)}</time>
        </p>
      </div>
    </li>
  );
}

function LoadingRows() {
  return (
    <div role="status" data-testid="sessions-loading" className="flex flex-col gap-3">
      <div aria-hidden="true" className="motion-safe:animate-pulse">
        {[0, 1, 2].map((row) => (
          <div
            key={row}
            className="flex min-h-[4.5rem] items-center gap-3 border-b border-m1-line py-3"
          >
            <div className="h-8 w-8 shrink-0 rounded-full bg-m1-surface-2" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-3 w-40 max-w-full rounded-m1-sm bg-m1-surface-2" />
              <div className="h-2.5 w-28 max-w-full rounded-m1-sm bg-m1-surface-2" />
              <div className="h-2.5 w-52 max-w-full rounded-m1-sm bg-m1-surface-2" />
            </div>
          </div>
        ))}
      </div>
      {/* Visible, not sr-only: a skeleton with no label reads as an empty list. */}
      <p className="text-m1-xs leading-5 text-m1-ink-3">Loading sessions…</p>
    </div>
  );
}

/**
 * "Devices": the cookie-session management surface.
 *
 * Security posture: the page authenticates only with the same-origin HttpOnly
 * cookie, asks for no-store, and never receives or renders a session token.
 * Responses are reduced to fixed copy and allowlisted fields, so backend error
 * text and raw user agents cannot reach the DOM.
 */
export function Sessions({
  auth: authPort = betterAuthClient,
  sessions: sessionsPort = sessionsClient,
  devices: registryPort = webDeviceRegistry,
  deviceCache: cachePort = localDeviceTable,
  removal: removalPort = localDeviceRemoval,
  enforcement: enforcementPort = webDeviceEnforcement,
  slowLoadMs = SLOW_LOAD_MS,
  embedded = false,
  onCurrentSessionRevoked,
  showSessions = true
}: SessionsProps = {}) {
  // Management needs the cookie session and entitlement, not an entitlement token.
  const auth = useM1Auth(authPort, { sessionOnly: true });
  const [sessions, setSessions] = useState<readonly SessionSummary[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SessionsError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [focusContentAfterChange, setFocusContentAfterChange] = useState(false);
  const pageRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);
  const [deviceRegistry, setDeviceRegistry] = useState<DeviceRegistryState>({ status: "idle" });
  const [deviceCache, setDeviceCache] = useState<DeviceCacheState>({
    status: "idle",
    entries: null,
    localDeviceId: null
  });
  const [deviceReloadKey, setDeviceReloadKey] = useState(0);
  const [deviceRefreshing, setDeviceRefreshing] = useState(false);
  const [confirmingDeviceId, setConfirmingDeviceId] = useState<string | null>(null);
  const [removingDeviceId, setRemovingDeviceId] = useState<string | null>(null);
  // State updates are batched, so a double-click can reach `removeDevice` twice
  // before `removingDeviceId` renders. The ref closes that window.
  const removingRef = useRef(false);
  const [deviceError, setDeviceError] = useState<DevicesErrorKind | null>(null);
  const [removalNotice, setRemovalNotice] = useState<RemovalNotice | null>(null);
  // Session floors: ids this browser removed, and ids the server refused
  // because they are this install. Both outrank a lagging registry response.
  const [recentlyRemoved, setRecentlyRemoved] = useState<ReadonlyMap<string, string>>(
    () => new Map()
  );
  const [refusedCurrentDeviceIds, setRefusedCurrentDeviceIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const removalNoticeRef = useRef<HTMLParagraphElement>(null);
  const [sessionsNotice, setSessionsNotice] = useState<SessionsNotice | null>(null);
  const [bulkError, setBulkError] = useState<SessionsErrorKind | null>(null);
  const [confirmingSignOutAll, setConfirmingSignOutAll] = useState(false);
  const [revokingAll, setRevokingAll] = useState(false);
  const [runbookDeviceId, setRunbookDeviceId] = useState<string | null>(null);
  const [enforcementState, setEnforcementState] = useState<DeviceEnforcementState>({
    status: "idle",
    read: NOT_ENFORCED
  });
  const sessionsHeadingId = useId();
  const devicesHeadingId = useId();

  const signedIn = isSignedIn(auth.status);
  const invalidateSession = auth.invalidateSession;
  const userId = auth.userId;

  useEffect(() => {
    if (embedded) return;
    if (typeof document === "undefined") return;
    const previous = document.title;
    document.title = "Devices and sessions · Cottage";
    return () => {
      document.title = previous;
    };
  }, [embedded]);

  // A full-page screen otherwise starts with focus on the document, so a
  // screen reader begins at the top with no page name. Place focus on the page
  // region when it mounts (after the auth gate resolves), and again when the
  // document comes back from the back/forward cache. A control the user is
  // already on is never pulled away. Embedded, the hosting surface owns focus.
  const placePageFocus = useCallback((): void => {
    if (embedded) return;
    const page = pageRef.current;
    if (page === null) return;
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (active !== null && active !== document.body) return;
    page.focus({ preventScroll: true });
  }, [embedded]);

  const attachPage = useCallback(
    (node: HTMLElement | null): void => {
      pageRef.current = node;
      if (node === null) return;
      placePageFocus();
    },
    [placePageFocus]
  );

  useEffect(() => {
    if (embedded) return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    window.addEventListener("pageshow", placePageFocus);
    return () => window.removeEventListener("pageshow", placePageFocus);
  }, [embedded, placePageFocus]);

  // The server registry is the authority for which devices exist and whether
  // one is removed. The Evolu table below is only a label/activity cache: a
  // browser with no Account Secret can still list and remove a lost device, a
  // server-only device still appears, and a removal made elsewhere replaces a
  // stale local row on every load or refresh.
  useEffect(() => {
    if (!signedIn) {
      setDeviceRegistry({ status: "idle" });
      setDeviceRefreshing(false);
      return;
    }

    let active = true;
    // A refresh keeps the rows the user is reading. Only the first read has no
    // list to keep, so only it replaces the section with a loading line.
    setDeviceRegistry((current) => (current.status === "ready" ? current : { status: "loading" }));
    setDeviceRefreshing(true);
    void registryPort
      .list()
      .then((result) => {
        if (!active) return;
        setDeviceRefreshing(false);
        if (result.kind === "ok") {
          setDeviceRegistry({ status: "ready", devices: result.devices });
          return;
        }
        if (result.kind === "unauthenticated") {
          invalidateSession(ERROR_COPY.unauthenticated);
          return;
        }
        setDeviceRegistry({ status: "unavailable", kind: result.kind });
      })
      .catch(() => {
        if (!active) return;
        setDeviceRefreshing(false);
        setDeviceRegistry({ status: "unavailable", kind: "unknown" });
      });

    return () => {
      active = false;
    };
  }, [deviceReloadKey, invalidateSession, registryPort, signedIn]);

  // Labels and cached write times. A failed or absent cache is not a device
  // list failure: the registry rows simply render with their short ids.
  useEffect(() => {
    if (!signedIn || userId === null) {
      setDeviceCache({ status: "idle", entries: null, localDeviceId: null });
      return;
    }

    let active = true;
    setDeviceCache((current) => ({ ...current, status: "loading" }));
    void cachePort
      .list({ userId })
      .then((result) => {
        if (!active) return;
        setDeviceCache({
          status: result.kind === "ok" ? "ready" : "unavailable",
          entries: result.kind === "ok" ? result.entries : null,
          localDeviceId: result.localDeviceId
        });
      })
      .catch(() => {
        if (active) {
          setDeviceCache({ status: "unavailable", entries: null, localDeviceId: null });
        }
      });

    return () => {
      active = false;
    };
  }, [cachePort, deviceReloadKey, signedIn, userId]);

  useEffect(() => {
    if (!signedIn || userId === null) {
      setEnforcementState({ status: "idle", read: NOT_ENFORCED });
      return;
    }

    let active = true;
    setEnforcementState((current) => ({ status: "loading", read: current.read }));
    void enforcementPort
      .read({ userId })
      .then((read) => {
        if (active) setEnforcementState({ status: "ready", read });
      })
      .catch(() => {
        // A policy read that fails keeps the pre-enforcement wording, which is
        // the one that never claims more than the client can prove.
        if (active) setEnforcementState({ status: "ready", read: NOT_ENFORCED });
      });

    return () => {
      active = false;
    };
  }, [enforcementPort, signedIn, userId]);

  useEffect(() => {
    // A devices-only surface never reads the session list: nothing it renders
    // could show the answer, and the request would be the only trace of a group
    // the tab does not have.
    if (!signedIn || !showSessions) return;

    let active = true;
    setLoading(true);
    setError(null);
    setConfirmingId(null);

    void sessionsPort
      .list()
      .then((result) => {
        if (!active) return;
        if (result.kind === "ok") {
          setSessions(result.sessions);
          setLoading(false);
          return;
        }
        if (result.kind === "unauthenticated") {
          invalidateSession(ERROR_COPY.unauthenticated);
          return;
        }
        setSessions(null);
        setError({
          kind: result.kind === "revoked" || result.kind === "gone" ? "unknown" : result.kind,
          action: "load"
        });
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setSessions(null);
        setError({ kind: "unknown", action: "load" });
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [invalidateSession, reloadKey, sessionsPort, showSessions, signedIn]);

  const retry = useCallback(() => {
    setError(null);
    setBulkError(null);
    // The Retry button unmounts when the error clears. Ask the list effect to
    // take focus once the rows (or the empty state) are back.
    setFocusContentAfterChange(true);
    setReloadKey((key) => key + 1);
  }, []);

  const retryDevices = useCallback(() => {
    setDeviceReloadKey((key) => key + 1);
  }, []);

  // A confirmed removal unmounts the row and the confirmation that owned
  // focus. The status notice is the surviving record of what happened, so it
  // takes focus rather than letting it fall to the document.
  useEffect(() => {
    if (removalNotice === null) return;
    removalNoticeRef.current?.focus();
  }, [removalNotice]);

  // Both loads are screen-level, so they share the stall admission. The hooks
  // run before the signed-out early return; `signedIn` is false there, so a
  // gate that is not loading can never be announced as stalled.
  const listPending = showSessions && signedIn && loading && sessions === null;
  const listStalled = useStalledLoad(listPending, reloadKey, slowLoadMs);
  const devicesStalled = useStalledLoad(
    signedIn && deviceRegistry.status === "loading",
    deviceReloadKey,
    slowLoadMs
  );

  // A successful revoke or retry unmounts the control that owned focus. Move
  // focus to the list (or its empty state) once it exists instead of letting it
  // fall to the document. The flag survives until a target is on screen, so it
  // covers a retry that is still loading when it is set.
  useEffect(() => {
    if (!focusContentAfterChange) return;
    const target = listRef.current ?? emptyRef.current;
    if (target === null) return;
    setFocusContentAfterChange(false);
    target.focus();
  }, [focusContentAfterChange, sessions]);

  async function revoke(session: SessionSummary): Promise<void> {
    if (revokingId !== null) return;

    setRevokingId(session.id);
    setError(null);
    setBulkError(null);
    try {
      const result = await sessionsPort.revoke(session.id);

      if (result.kind === "revoked" || result.kind === "gone") {
        setConfirmingId(null);
        if (session.current) {
          // The server already dropped the cookie session. Clear the local
          // view and leave the page rather than showing a list that cannot
          // authenticate. Embedded, the host owns what "leaving" means: the
          // Settings shell closes the tab instead of loading the home page.
          await auth.signOut();
          if (embedded) {
            onCurrentSessionRevoked?.();
            return;
          }
          leaveForHome();
          return;
        }
        setSessions((current) =>
          current === null ? current : current.filter((entry) => entry.id !== session.id)
        );
        setFocusContentAfterChange(true);
        setReloadKey((key) => key + 1);
        return;
      }

      setConfirmingId(null);
      if (result.kind === "unauthenticated") {
        invalidateSession(ERROR_COPY.unauthenticated);
        return;
      }
      setError({ kind: result.kind === "ok" ? "unknown" : result.kind, action: "revoke" });
    } catch {
      setConfirmingId(null);
      setError({ kind: "unknown", action: "revoke" });
    } finally {
      setRevokingId(null);
    }
  }

  async function removeDevice(entry: RegistryDeviceRow): Promise<void> {
    if (removingRef.current || removingDeviceId !== null || userId === null || entry.local) return;

    removingRef.current = true;
    setRemovingDeviceId(entry.deviceId);
    setBulkError(null);
    setDeviceError(null);
    setRemovalNotice(null);
    try {
      const result = await removalPort.remove({ userId, deviceId: entry.deviceId });
      setConfirmingDeviceId(null);
      if (result.kind === "device-revoked") {
        // The end state already holds. Do not write a cache row for a removal
        // this request did not perform, but still reload both lists: the
        // server may have deleted this device's sessions earlier.
        setRemovalNotice({ kind: "already-removed" });
        setDeviceReloadKey((key) => key + 1);
        setReloadKey((key) => key + 1);
        return;
      }
      if (result.kind === "current-device") {
        // The server is the only reliable witness here: the stored key may be
        // absent or corrupt, which is why the row rendered unmarked. Remember
        // the id for this session so the row is marked and Remove disappears.
        setRefusedCurrentDeviceIds((current) => new Set(current).add(entry.deviceId));
        setDeviceError(result.kind);
        return;
      }
      if (result.kind !== "removed") {
        setDeviceError(result.kind);
        return;
      }
      const removedAt = result.revokedAt ?? new Date().toISOString();
      setRecentlyRemoved((current) => new Map(current).set(entry.deviceId, removedAt));
      setRemovalNotice({
        kind: "removed",
        complete: result.complete,
        pending: result.pending
      });
      setDeviceReloadKey((key) => key + 1);
      // DELETE deletes the removed device's sessions. Without this reload the
      // rows stay on screen until a manual refresh.
      setReloadKey((key) => key + 1);
    } catch {
      setConfirmingDeviceId(null);
      setDeviceError("unknown");
    } finally {
      removingRef.current = false;
      setRemovingDeviceId(null);
    }
  }

  /**
   * Signs out every non-current session, accumulating failures instead of
   * stopping at the first one: a single stubborn row must not leave the rest
   * signed in after the user asked for all of them.
   */
  async function revokeOtherSessions(): Promise<{
    failed: number;
    firstKind: SessionsErrorKind | null;
    count: number;
  }> {
    const targets = (sessions ?? []).filter((session) => !session.current);
    let failed = 0;
    let firstKind: SessionsErrorKind | null = null;

    for (const session of targets) {
      try {
        const result = await sessionsPort.revoke(session.id);
        if (result.kind === "revoked" || result.kind === "gone") continue;
        if (result.kind === "unauthenticated") {
          invalidateSession(ERROR_COPY.unauthenticated);
          return { failed: targets.length, firstKind: "unauthenticated", count: targets.length };
        }
        failed += 1;
        firstKind ??= result.kind === "ok" ? "unknown" : result.kind;
      } catch {
        failed += 1;
        firstKind ??= "unknown";
      }
    }

    return { failed, firstKind, count: targets.length };
  }

  async function signOutAllOtherSessions(): Promise<void> {
    if (busy) return;
    setRevokingAll(true);
    setError(null);
    setBulkError(null);
    setSessionsNotice(null);
    const result = await revokeOtherSessions();
    setConfirmingSignOutAll(false);
    setRevokingAll(false);
    setReloadKey((key) => key + 1);
    if (result.failed > 0) {
      setBulkError(result.firstKind ?? "unknown");
      return;
    }
    setSessionsNotice({ kind: "signed-out", count: result.count });
  }

  /**
   * The "I don't recognize this device" runbook: remove the device first, then
   * sign out every other session. Both are attempted even when one fails, so
   * the containment the user asked for is not half-applied without a record of
   * which half failed.
   */
  async function runRunbook(entry: RegistryDeviceRow): Promise<void> {
    if (busy || userId === null) return;
    setRevokingAll(true);
    setError(null);
    setBulkError(null);
    setDeviceError(null);
    setRemovalNotice(null);
    setSessionsNotice(null);

    let failedRemoval: DevicesErrorKind | null = null;
    try {
      const result = await removalPort.remove({ userId, deviceId: entry.deviceId });
      if (result.kind === "removed") {
        const removedAt = result.revokedAt ?? new Date().toISOString();
        setRecentlyRemoved((current) => new Map(current).set(entry.deviceId, removedAt));
        setRemovalNotice({ kind: "removed", complete: result.complete, pending: result.pending });
        setDeviceReloadKey((key) => key + 1);
      } else if (result.kind === "current-device") {
        setRefusedCurrentDeviceIds((current) => new Set(current).add(entry.deviceId));
        failedRemoval = result.kind;
      } else if (result.kind !== "device-revoked") {
        failedRemoval = result.kind;
      }
    } catch {
      failedRemoval = "unknown";
    }

    const revoked = await revokeOtherSessions();
    setRunbookDeviceId(null);
    setRevokingAll(false);
    setReloadKey((key) => key + 1);

    if (failedRemoval !== null) setDeviceError(failedRemoval);
    if (revoked.failed > 0) {
      setBulkError(revoked.firstKind ?? "unknown");
      return;
    }
    setSessionsNotice({ kind: "signed-out", count: revoked.count });
  }

  if (!signedIn) {
    if (embedded) {
      // A quiet line, not the auth page: the host already owns the layout, the
      // one heading, and focus. Nothing here is a control, so nothing grabs.
      return (
        <p
          role="status"
          data-testid="sessions-embedded-gate"
          className="text-m1-sm leading-5 text-m1-ink-3"
        >
          {auth.status === "loading"
            ? "Checking your session…"
            : showSessions
              ? "Sign in to manage sessions and devices."
              : "Sign in to manage devices."}
        </p>
      );
    }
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

  const ordered = sessions === null ? null : sortSessions(sessions);
  const empty = ordered !== null && ordered.length === 0;
  const busy = revokingId !== null || revokingAll;
  const hasOtherSessions = ordered?.some((session) => !session.current) ?? false;
  const removalBusy = removingDeviceId !== null || revokingAll;
  const enforced = enforcementState.read.enforced;
  const removalEffect = enforced ? DEVICE_REMOVAL_EFFECT_ENFORCED : DEVICE_REMOVAL_EFFECT;
  // The registry decides existence and removal. The cache only decorates the
  // rows it already returned, so a forged or stale local row cannot add or hide
  // a device.
  const devices =
    deviceRegistry.status === "ready"
      ? mergeRegistryDevices({
          server: deviceRegistry.devices,
          cache: deviceCache.entries,
          localDeviceId: deviceCache.localDeviceId,
          recentlyRemoved,
          currentDeviceIds: [...refusedCurrentDeviceIds]
        })
      : [];
  const activeDevices = devices.filter((entry) => entry.state === "active");
  const removedDevices = devices.filter((entry) => entry.state === "revoked");
  const registryReady = deviceRegistry.status === "ready";
  const registryLoading = deviceRegistry.status === "idle" || deviceRegistry.status === "loading";
  const devicesEmpty = registryReady && devices.length === 0;
  const cacheUnavailable =
    registryReady && deviceCache.status === "unavailable" && devices.length > 0;
  // Embedded in Settings, the tab owns the one h2; the groups below it are h3.
  const SectionHeading = embedded ? "h3" : "h2";
  const sectionHeading = embedded ? EMBEDDED_SECTION_HEADING : PAGE_SECTION_HEADING;
  // A devices-only surface is hosted under a heading that already names this
  // group, so the component does not repeat the word above its own list. Its
  // rows also draw as one settings panel, the treatment every other group on
  // the tab uses; a bare list beside them reads unfinished.
  const embeddedDevicesOnly = embedded && !showSessions;

  const body = (
    // The Settings section already names this group; a second identical label
    // would announce the same name twice on one tab.
    <section
      ref={embedded ? undefined : attachPage}
      tabIndex={-1}
      aria-label={embedded ? undefined : "Devices and sessions"}
      data-testid="sessions-page"
      className="flex min-w-0 flex-col gap-6 focus:!outline-none"
    >
      {showSessions && (error !== null || bulkError !== null) && (
        <div
          role="alert"
          data-testid="sessions-error"
          className="flex flex-wrap items-center gap-x-2 gap-y-3 py-1"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-m1-danger" aria-hidden="true" />
          <p className="min-w-0 flex-1 text-m1-sm text-m1-danger">
            {bulkError !== null
              ? `Some sessions were not signed out. ${ERROR_COPY[bulkError]}`
              : error === null
                ? null
                : error.action === "revoke"
                  ? `That session was not revoked. ${ERROR_COPY[error.kind]}`
                  : ERROR_COPY[error.kind]}
          </p>
          <M1Button
            type="button"
            variant="secondary"
            size="sm"
            className="px-3 !text-m1-xs"
            onClick={retry}
            aria-label="Retry"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </M1Button>
        </div>
      )}

      {deviceError !== null && (
        <div
          role="alert"
          data-testid="sessions-device-error"
          className="flex flex-wrap items-start gap-x-2 gap-y-3 py-1"
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-m1-danger"
            aria-hidden="true"
          />
          <p className="min-w-0 flex-1 text-m1-sm text-m1-danger">
            {deviceError === "device-revoked"
              ? DEVICE_ERROR_COPY["device-revoked"]
              : `That device was not removed. ${DEVICE_ERROR_COPY[deviceError]}`}
          </p>
        </div>
      )}

      {showSessions ? (
        <section aria-labelledby={sessionsHeadingId} className="flex min-w-0 flex-col gap-3">
          <SectionHeading id={sessionsHeadingId} className={sectionHeading}>
            Sessions
          </SectionHeading>

          {listPending ? <LoadingRows /> : null}

          {listStalled ? (
            <SlowLoadNotice testId="sessions-list-slow" actionLabel="Try again" onAction={retry}>
              This is taking longer than usual. The session list has not loaded yet.
            </SlowLoadNotice>
          ) : null}

          {/* A failed load leaves the group empty; the line keeps that from
              reading as an account with no sessions. The alert above names the
              failure and carries the retry. */}
          {!listPending && ordered === null && error !== null ? (
            <p
              data-testid="sessions-list-unavailable"
              className="text-m1-xs leading-5 text-m1-ink-3"
            >
              Sessions could not be loaded.
            </p>
          ) : null}

          {empty ? (
            <div
              ref={emptyRef}
              data-testid="sessions-empty"
              tabIndex={-1}
              className="flex items-center gap-3 py-6 text-m1-ink-3"
            >
              <DeviceIcon formFactor="unknown" className="h-4 w-4 shrink-0" />
              <p className="text-m1-sm">No active sessions.</p>
            </div>
          ) : null}

          {ordered !== null && ordered.length > 0 ? (
            <ul ref={listRef} tabIndex={-1} aria-label="Sessions" aria-busy={loading || undefined}>
              {ordered.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  confirming={confirmingId === session.id}
                  busy={busy}
                  inert={
                    (confirmingId !== null && confirmingId !== session.id) ||
                    confirmingDeviceId !== null
                  }
                  onRequestRevoke={() => setConfirmingId(session.id)}
                  onCancel={() => setConfirmingId(null)}
                  onConfirm={() => void revoke(session)}
                />
              ))}
            </ul>
          ) : null}

          {sessionsNotice !== null ? (
            <p
              role="status"
              data-testid="sessions-notice"
              className="text-m1-xs leading-5 text-m1-ink-2"
            >
              {sessionsNotice.count === 0
                ? "There were no other sessions to sign out."
                : `Signed out ${sessionsNotice.count} other session${
                    sessionsNotice.count === 1 ? "" : "s"
                  }.`}
            </p>
          ) : null}

          {hasOtherSessions ? (
            confirmingSignOutAll ? (
              <div
                role="alertdialog"
                aria-label="Sign out all other sessions?"
                data-testid="sessions-signout-all-confirm"
                className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-danger-soft p-3"
              >
                <p className="text-m1-sm leading-5 text-m1-ink">
                  Sign out every other session? Those devices will need to sign in again. This
                  device stays signed in.
                </p>
                <div className="flex items-center justify-end gap-2">
                  <M1Button
                    autoFocus
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setConfirmingSignOutAll(false)}
                    disabled={busy}
                  >
                    Cancel
                  </M1Button>
                  <M1Button
                    type="button"
                    variant="danger"
                    size="sm"
                    onClick={() => void signOutAllOtherSessions()}
                    disabled={busy}
                    data-testid="sessions-signout-all-confirm-button"
                  >
                    Sign out all
                  </M1Button>
                </div>
              </div>
            ) : (
              <M1Button
                type="button"
                variant="ghost"
                size="sm"
                className="relative self-start px-2 !text-m1-xs font-medium text-m1-ink-3 after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:text-m1-danger"
                onClick={() => {
                  setError(null);
                  setSessionsNotice(null);
                  setConfirmingSignOutAll(true);
                }}
                disabled={busy}
                data-testid="sessions-signout-all"
              >
                Sign out all other sessions
              </M1Button>
            )
          ) : null}
        </section>
      ) : null}

      <section
        data-testid="sessions-devices"
        aria-labelledby={embeddedDevicesOnly ? undefined : devicesHeadingId}
        className="flex min-w-0 flex-col gap-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {embeddedDevicesOnly ? null : (
              <SectionHeading id={devicesHeadingId} className={sectionHeading}>
                Devices
              </SectionHeading>
            )}
            {registryReady && devices.length > 0 ? (
              embedded ? (
                <details className="group flex flex-col gap-2">
                  <summary className={DISCLOSURE}>
                    What removal does
                    <ChevronDown
                      className="h-3 w-3 transition-transform duration-120 ease-m1-out group-open:rotate-180"
                      aria-hidden="true"
                      strokeWidth={1.5}
                    />
                  </summary>
                  <p className="max-w-[65ch] text-m1-xs leading-5 text-m1-ink-3">{removalEffect}</p>
                  <p className="max-w-[65ch] text-m1-xs leading-5 text-m1-ink-3">
                    {DEVICE_REMOVAL_SCOPE}
                  </p>
                </details>
              ) : (
                <>
                  <p className="max-w-[65ch] text-m1-xs leading-5 text-m1-ink-3">{removalEffect}</p>
                  <p className="max-w-[65ch] text-m1-xs leading-5 text-m1-ink-3">
                    {DEVICE_REMOVAL_SCOPE}
                  </p>
                </>
              )
            ) : null}
          </div>
          {registryReady ? (
            <M1Button
              type="button"
              variant="secondary"
              size="sm"
              className="shrink-0 px-3 !text-m1-xs"
              onClick={retryDevices}
              aria-label="Refresh devices"
              aria-busy={deviceRefreshing || undefined}
              data-testid="sessions-devices-refresh"
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", deviceRefreshing && "motion-safe:animate-spin")}
                aria-hidden="true"
              />
              Refresh
            </M1Button>
          ) : null}
        </div>

        {registryLoading ? (
          <p
            role="status"
            data-testid="sessions-devices-loading"
            className="text-m1-xs leading-5 text-m1-ink-3"
          >
            Loading devices…
          </p>
        ) : null}

        {deviceRegistry.status === "unavailable" ? (
          <div
            role="alert"
            data-testid="sessions-devices-error"
            className="flex flex-wrap items-start gap-x-2 gap-y-3 py-1"
          >
            <AlertTriangle
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-m1-danger"
              aria-hidden="true"
            />
            <p className="min-w-0 flex-1 text-m1-sm text-m1-danger">
              The device list could not be loaded. {DEVICE_ERROR_COPY[deviceRegistry.kind]}
            </p>
            <M1Button
              type="button"
              variant="secondary"
              size="sm"
              className="px-3 !text-m1-xs"
              onClick={retryDevices}
              aria-label="Retry loading devices"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry
            </M1Button>
          </div>
        ) : null}

        {devicesStalled ? (
          <SlowLoadNotice
            testId="sessions-devices-slow"
            actionLabel="Try again"
            onAction={retryDevices}
          >
            This is taking longer than usual. The device list has not loaded yet.
          </SlowLoadNotice>
        ) : null}

        {cacheUnavailable ? (
          <p
            data-testid="sessions-devices-cache-unavailable"
            className="text-m1-xs leading-5 text-m1-ink-3"
          >
            Device names are unavailable in this browser. If this browser is one of the devices
            below, its row may be unmarked and will refuse removal; the list itself comes from your
            account&apos;s device list.
          </p>
        ) : null}

        {activeDevices.length > 0 ? (
          <ul
            aria-label="Devices"
            aria-busy={deviceRefreshing || undefined}
            className={cn(
              embeddedDevicesOnly &&
                "flex flex-col overflow-hidden rounded-m1-lg border border-m1-line bg-m1-surface"
            )}
          >
            {activeDevices.map((entry) => (
              <ActiveDeviceRow
                key={entry.deviceId}
                entry={entry}
                grouped={embeddedDevicesOnly}
                enforced={enforced}
                confirming={confirmingDeviceId === entry.deviceId}
                runbook={runbookDeviceId === entry.deviceId}
                busy={removalBusy}
                inert={
                  (confirmingDeviceId !== null && confirmingDeviceId !== entry.deviceId) ||
                  confirmingId !== null
                }
                canRemove={!entry.local}
                canRunbook={showSessions}
                runbookBody={enforced ? RUNBOOK_EFFECT_ENFORCED : RUNBOOK_EFFECT}
                onRequestRemove={() => {
                  setDeviceError(null);
                  setRemovalNotice(null);
                  setRunbookDeviceId(null);
                  setConfirmingDeviceId(entry.deviceId);
                }}
                onCancel={() => setConfirmingDeviceId(null)}
                onConfirm={() => void removeDevice(entry)}
                onRunbook={() => {
                  setDeviceError(null);
                  setRemovalNotice(null);
                  setSessionsNotice(null);
                  setConfirmingDeviceId(null);
                  setRunbookDeviceId(entry.deviceId);
                }}
                onRunbookCancel={() => setRunbookDeviceId(null)}
                onRunbookConfirm={() => void runRunbook(entry)}
              />
            ))}
          </ul>
        ) : null}

        {devicesEmpty ? (
          <div
            data-testid="sessions-devices-empty"
            className="flex flex-col gap-1 py-3 text-m1-ink-3"
          >
            <p className="text-m1-sm leading-5">No devices are registered for this account yet.</p>
            <p className="text-m1-xs leading-5">
              A device appears here after it signs in or is linked.
            </p>
          </div>
        ) : null}

        {removedDevices.length > 0 ? (
          <details data-testid="sessions-removed-devices" className="group flex flex-col gap-2">
            <summary className={DISCLOSURE_ROW}>
              <span className={sectionHeading}>Removed devices</span>
              <span className="text-m1-xs leading-5 text-m1-ink-3">{removedDevices.length}</span>
              <ChevronDown
                className="h-3 w-3 shrink-0 text-m1-ink-3 transition-transform duration-120 ease-m1-out group-open:rotate-180"
                aria-hidden="true"
                strokeWidth={1.5}
              />
            </summary>
            <ul aria-label="Removed devices">
              {removedDevices.map((entry) => (
                <RemovedDeviceRow
                  key={`${entry.deviceId}:${entry.revokedAt ?? entry.state}`}
                  entry={entry}
                />
              ))}
            </ul>
          </details>
        ) : null}
      </section>

      {removalNotice !== null ? (
        <p
          ref={removalNoticeRef}
          role="status"
          tabIndex={-1}
          data-testid="sessions-device-notice"
          className={cn(
            "text-pretty text-m1-xs leading-5 focus:!outline-none",
            removalNotice.kind === "removed" && !removalNotice.complete
              ? "text-m1-warning"
              : "text-m1-ink-2"
          )}
        >
          {removalNoticeCopy(removalNotice, removalEffect)}
        </p>
      ) : null}
    </section>
  );

  if (embedded) return body;

  return (
    <AuthPageLayout
      testId="sessions-card"
      width="devices"
      title="Devices and sessions"
      aboveTitle={<BackLink />}
    >
      {body}
    </AuthPageLayout>
  );
}
