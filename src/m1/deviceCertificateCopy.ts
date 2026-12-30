/**
 * Fixed copy for every terminal certificate refusal.
 *
 * A refusal means the app can read local history but cannot sync. That must be
 * named on screen instead of leaving a quiet local-only app: only
 * `device_revoked` has its own screen, and a transient failure that falls back
 * to an uncertified transport on a pre-enforcement build is not a refusal.
 *
 * The notice describes a withheld transport, never a failed attempt: a forced
 * refresh that fails while the previous certificate still has time left keeps
 * syncing, so it must not announce "nothing is sent". `withheld` is the single
 * condition, checked before the code is read.
 */

import type { DeviceCertError, DeviceCertErrorCode } from "@/ports/deviceCert";

export type DeviceCertificateNoticeAction = "retry" | "manage-devices" | "relink" | "sign-in";

export interface DeviceCertificateNoticeCopy {
  readonly title: string;
  readonly body: string;
  readonly action: DeviceCertificateNoticeAction;
  readonly actionLabel: string;
  /**
   * A second way out when the primary action needs another screen first. The
   * device cap needs the devices screen to free a slot and then a retry; one
   * button cannot do both.
   */
  readonly secondaryAction?: DeviceCertificateNoticeAction;
  readonly secondaryActionLabel?: string;
}

const RETRY: Pick<DeviceCertificateNoticeCopy, "action" | "actionLabel"> = {
  action: "retry",
  actionLabel: "Retry"
};

const SIGN_IN: Pick<DeviceCertificateNoticeCopy, "action" | "actionLabel"> = {
  action: "sign-in",
  actionLabel: "Sign in again"
};

const RELINK: Pick<DeviceCertificateNoticeCopy, "action" | "actionLabel"> = {
  action: "relink",
  actionLabel: "Link again"
};

const CANNOT_SYNC: DeviceCertificateNoticeCopy = {
  title: "This device isn't ready yet",
  body: "Nothing is sent from this device. Chats already here stay readable and nothing was lost.",
  ...RETRY
};

/** The copy for a typed refusal, or null when there is nothing to surface. */
export function deviceCertificateNoticeCopy(input: {
  readonly error: DeviceCertError | null;
  readonly enforced: boolean;
  readonly withheld: boolean;
}): DeviceCertificateNoticeCopy | null {
  // A live transport is not a refusal, whatever the last attempt said. A
  // failed refresh over a certificate that still has time left keeps syncing,
  // and an announcement here would be a false "nothing is sent" forever.
  if (!input.withheld) return null;
  const code: DeviceCertErrorCode | undefined = input.error?.code;
  if (code === undefined) return null;
  switch (code) {
    case "device_revoked":
      // The removed-device screen owns this state.
      return null;
    case "device-limit":
      return {
        title: "This account has reached its device limit",
        body: "Remove a device you no longer use, then retry. This device can be used again after that.",
        action: "manage-devices",
        actionLabel: "Manage devices",
        secondaryAction: "retry",
        secondaryActionLabel: "Retry"
      };
    case "device-owner-mismatch":
      return {
        title: "This device belongs to another account",
        body: "To use this account here, link this device again.",
        ...RELINK
      };
    case "invalid-credential":
      return {
        title: "This device needs to be linked again",
        body: "Link this device again, or delete local data if you no longer use it.",
        ...RELINK
      };
    case "owner-not-registered":
      // Signing in reloads the same local Account Secret and recreates the same
      // owner, so it cannot change the refusal. A new device identity is the
      // only client-side recovery, whether this install is primary or linked.
      return {
        title: "This device isn't linked",
        body: "Link this device again from a device you still control. Local threads stay readable here.",
        ...RELINK
      };
    case "unauthorized":
      return {
        title: "Your sign-in is no longer valid",
        body: "Sign in again to save threads to your account. Local threads stay readable here.",
        ...SIGN_IN
      };
    case "network":
    case "rate-limited":
    case "server-error":
    case "timeout":
      // Pre-enforcement builds fall back to the configured transport, so the
      // app is not local-only and there is nothing terminal to announce.
      return input.enforced ? CANNOT_SYNC : null;
    default:
      return CANNOT_SYNC;
  }
}
