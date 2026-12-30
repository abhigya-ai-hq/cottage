/**
 * One-time notice that a verified device joined this account, or a persistent
 * warning that a device row did not verify.
 *
 * The notice is a bar above the transcript: one hairline, a status label at
 * reading size, and the two controls that matter. Dismissing it only hides it
 * for this set of ids; the baseline is already persisted, so a reload does not
 * bring it back. A different device that links later produces a new signature
 * and becomes visible again.
 */

import { useState } from "react";
import { AlertTriangle, MonitorSmartphone, X } from "lucide-react";
import { cn } from "@/utils/utils";
import { M1Button } from "./ui/M1Button";
import { formatLinkedDate, type LinkedDevice } from "./deviceBaseline";

function deviceSignature(devices: readonly LinkedDevice[], unverified: readonly string[]): string {
  return [
    ...devices.map((device) => `new:${device.deviceId}`).sort(),
    ...unverified.map((deviceId) => `unverified:${deviceId}`).sort()
  ].join("|");
}

function LinkSentence({ device }: { readonly device: LinkedDevice }) {
  const date = formatLinkedDate(device.signedAt);
  const label = device.label;
  if (label === null) {
    return date === null ? <>A new device was linked.</> : <>A new device was linked on {date}.</>;
  }
  // The label is written by the linking device and is not part of the signed
  // credential; the sentence still says only what the list claims.
  return (
    <>
      A device identifying itself as{" "}
      <strong className="font-semibold text-m1-ink">{`"${label}"`}</strong>
      {date === null ? " was linked." : ` was linked on ${date}.`}
    </>
  );
}

export function DeviceLinkNotice({
  newDevices,
  unverifiedDeviceIds,
  unverifiedCount,
  onReviewDevices
}: {
  readonly newDevices: readonly LinkedDevice[];
  /** Deduped ids; used for the dismissal signature. */
  readonly unverifiedDeviceIds: readonly string[];
  /** Raw row count, so three anonymous rows do not read as one. */
  readonly unverifiedCount: number;
  /** Web only: opens the Devices page. Native has no equivalent route yet. */
  readonly onReviewDevices?: () => void;
}) {
  const signature = deviceSignature(newDevices, unverifiedDeviceIds);
  const [dismissed, setDismissed] = useState<string | null>(null);

  if (signature === "" || dismissed === signature) return null;

  const unverified = unverifiedCount > 0;
  const multiple = newDevices.length > 1;

  const dismiss = (): void => {
    setDismissed(signature);
    // The button is about to unmount. Move focus to the chat region instead of
    // letting it fall to the document body.
    if (typeof document !== "undefined") {
      document.getElementById("m1-chat-main")?.focus();
    }
  };

  return (
    <div
      role={unverified ? "alert" : "status"}
      aria-live={unverified ? "assertive" : "polite"}
      data-testid="m1-device-link-notice"
      data-tone={unverified ? "danger" : "warning"}
      className={cn(
        "shrink-0 border-b",
        unverified ? "border-m1-danger/40 bg-m1-danger-soft" : "border-m1-line bg-m1-surface"
      )}
    >
      <div className="mx-auto flex w-full max-w-[720px] items-start gap-3 px-4 py-3 md:px-6 m1-wide:px-0">
        <span
          className={cn(
            "flex h-5 shrink-0 items-center",
            unverified ? "text-m1-danger" : "text-m1-ink-3"
          )}
        >
          {unverified ? (
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          ) : (
            <MonitorSmartphone className="h-4 w-4" aria-hidden="true" />
          )}
        </span>

        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-col gap-1">
            {unverified ? (
              <p className="break-words text-m1-sm leading-5 text-m1-ink">
                {unverifiedCount === 1
                  ? "A device in your list couldn't be verified, which may mean someone changed it."
                  : `${unverifiedCount} devices in your list couldn't be verified, which may mean someone changed them.`}
              </p>
            ) : null}

            {newDevices.length > 0 ? (
              <p className="break-words text-m1-sm leading-5 text-m1-ink-2">
                {multiple ? (
                  <>{newDevices.length} new devices were linked recently.</>
                ) : (
                  <LinkSentence device={newDevices[0]!} />
                )}{" "}
                If this wasn't you, review your devices.
              </p>
            ) : null}
          </div>

          {onReviewDevices !== undefined ? (
            <div>
              <M1Button
                type="button"
                variant="secondary"
                size="sm"
                className="px-3 !text-m1-xs"
                data-testid="m1-device-link-notice-review"
                onClick={onReviewDevices}
              >
                Review devices
              </M1Button>
            </div>
          ) : null}
        </div>

        <M1Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Dismiss device notice"
          data-testid="m1-device-link-notice-dismiss"
          onClick={dismiss}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </M1Button>
      </div>
    </div>
  );
}
