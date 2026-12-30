import { useState } from "react";
import { cn } from "@/utils/utils";
import { shortenDigest } from "./attestation";
import { formatMessageDay } from "./chat/dayDivider";
import type { TrustSurface } from "./trustStatus";

function pad(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

/**
 * The check time carries its day, never a bare clock. A relative label without
 * a date is wrong tomorrow, and "Checked" without a time cannot be compared
 * with the report.
 */
function checkedLabel(surface: TrustSurface, now: Date): string | null {
  if (surface.checkedAt === null) return null;
  const parsed = new Date(surface.checkedAt);
  if (!Number.isFinite(parsed.getTime())) return null;
  const day = formatMessageDay(surface.checkedAt, now);
  if (day === null) return null;

  const checked = `Checked ${day.label}, ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
  return surface.firstUse ? `${checked} · first time` : checked;
}

const ACTION =
  "relative inline-flex min-h-11 items-center text-m1-sm leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface";
const STRONG = "font-semibold text-m1-ink hover:text-m1-ink-2";
const QUIET =
  "text-m1-ink-3 underline decoration-m1-line-2 underline-offset-[3px] hover:text-m1-ink hover:decoration-current";
const DANGER =
  "text-m1-danger underline decoration-m1-danger/40 underline-offset-[3px] hover:decoration-current";

/**
 * The note the line opens, inside the composer. It is one short paragraph and,
 * when there is a decision, one inline confirmation. Nothing here is behind a
 * second surface, and closing it never changes what was sent.
 */
export function TrustNote({
  surface,
  now,
  onRetry,
  onAccept,
  onClose,
  onDetails
}: {
  surface: TrustSurface;
  now: Date;
  onRetry: () => void;
  onAccept: () => void;
  onClose: () => void;
  onDetails: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  const acceptLabel =
    surface.label === "Program changed" ? "Use the new version" : "Use this fingerprint";

  const body = confirming
    ? surface.label === "Program changed"
      ? "Let the new version read your messages?"
      : "Use this fingerprint from now on?"
    : surface.body;
  const meta = confirming
    ? surface.label === "Program changed"
      ? "This replaces the saved fingerprint."
      : "This replaces the one that couldn't be read."
    : (checkedLabel(surface, now) ?? surface.detail);

  return (
    <div id="m1-trust-note" data-testid="m1-trust-note" className="px-4 pb-1 pt-2.5">
      <div className="flex flex-col gap-2 border-t border-m1-line pt-2.5">
        <p className="text-m1-sm leading-5 text-m1-ink-2">{body}</p>

        {surface.compare !== null && !confirming ? (
          <p className="m1-mono break-words text-m1-2xs leading-4 tracking-[0.04em] text-m1-ink-3">
            Saved {shortenDigest(surface.compare.saved, 6, 4)} · Now{" "}
            {shortenDigest(surface.compare.now, 6, 4)}
          </p>
        ) : null}

        {meta !== null ? <p className="text-m1-2xs leading-4 text-m1-ink-3">{meta}</p> : null}

        {surface.acceptFailed && !confirming ? (
          <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
            The new fingerprint couldn&apos;t be saved. Free some space and try again.
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 pt-2">
        {confirming ? (
          <>
            <button
              type="button"
              className={cn(ACTION, QUIET)}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className={cn(ACTION, DANGER)}
              onClick={() => {
                setConfirming(false);
                onAccept();
              }}
            >
              Yes, use it
            </button>
          </>
        ) : surface.canAccept ? (
          <>
            <button type="button" className={cn(ACTION, STRONG)} onClick={onClose}>
              Not now
            </button>
            <button
              type="button"
              className={cn(ACTION, DANGER)}
              onClick={() => setConfirming(true)}
            >
              {acceptLabel}
            </button>
          </>
        ) : surface.canRetry ? (
          <>
            <button type="button" className={cn(ACTION, STRONG)} onClick={onRetry}>
              Try again
            </button>
            <button type="button" className={cn(ACTION, QUIET)} onClick={onDetails}>
              Details
            </button>
          </>
        ) : (
          <button type="button" className={cn(ACTION, QUIET)} onClick={onDetails}>
            Details
          </button>
        )}
      </div>
    </div>
  );
}
