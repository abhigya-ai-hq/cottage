/**
 * The certificate-failure bar above the app shell.
 *
 * It spans the sidebar and the main column as one full-width strip, divided
 * from both by a single bottom hairline. It is a persistent status, not an
 * alert. The app is local-only until the refusal is resolved, but nothing here
 * is urgent: history stays readable and no data was lost, so it uses a polite
 * live region instead of interrupting the reader mid-sentence. The action is
 * the way out. Nothing here renders backend text; the copy module only produces
 * fixed strings.
 *
 * It is one compact row: the refusal on one line and its action. The longer
 * explanation stays as the tooltip and accessible description instead of
 * turning the strip into a warning banner.
 */

import { useId } from "react";
import { X } from "lucide-react";
import { M1Button } from "./ui/M1Button";
import type {
  DeviceCertificateNoticeAction,
  DeviceCertificateNoticeCopy
} from "./deviceCertificateCopy";

export type DeviceCertificateNoticeProps = {
  readonly copy: DeviceCertificateNoticeCopy;
  readonly busy?: boolean;
  readonly onAction: (action: DeviceCertificateNoticeAction) => void;
  readonly onDismiss?: () => void;
};

/** What the shell hands the chat: the fixed copy plus the way out. */
export type DeviceCertificateNoticeConfig = {
  readonly copy: DeviceCertificateNoticeCopy;
  readonly busy?: boolean;
  readonly onAction: (action: DeviceCertificateNoticeAction) => void;
};

export function DeviceCertificateNotice({
  copy,
  busy = false,
  onAction,
  onDismiss
}: DeviceCertificateNoticeProps) {
  const detailId = useId();
  const secondary =
    copy.secondaryAction !== undefined && copy.secondaryActionLabel !== undefined
      ? { action: copy.secondaryAction, label: copy.secondaryActionLabel }
      : null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="m1-cert-notice"
      className="w-full shrink-0 border-b border-m1-line bg-m1-surface-2"
    >
      <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2 md:flex-nowrap md:px-6">
        <p
          aria-describedby={detailId}
          title={copy.body}
          className="min-w-0 flex-1 text-m1-xs font-medium leading-5 text-m1-ink"
        >
          {copy.title}
          <span id={detailId} className="sr-only">
            {" "}
            {copy.body}
          </span>
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <M1Button
            type="button"
            variant="secondary"
            size="sm"
            className="px-3 !text-m1-xs"
            onClick={() => onAction(copy.action)}
            disabled={busy}
          >
            {copy.actionLabel}
          </M1Button>
          {secondary === null ? null : (
            <M1Button
              type="button"
              variant="ghost"
              size="sm"
              className="px-3 !text-m1-xs"
              onClick={() => onAction(secondary.action)}
              disabled={busy}
            >
              {secondary.label}
            </M1Button>
          )}
          {onDismiss === undefined ? null : (
            <M1Button
              type="button"
              variant="ghost"
              size="sm"
              className="px-2"
              aria-label="Dismiss sync notice"
              data-testid="m1-cert-notice-dismiss"
              onClick={onDismiss}
              disabled={busy}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </M1Button>
          )}
        </div>
      </div>
    </div>
  );
}
