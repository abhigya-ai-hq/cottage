import { useEffect, useLayoutEffect, useRef, type Ref } from "react";
import { M1Button } from "../ui/M1Button";
import { M1Seal } from "../ui/M1Seal";

/**
 * The recovery line under a prompt that has no answer and no attempt to
 * explain. It sits with the bubble, not at the end of the transcript, because
 * the prompt is what needs the action: the reader types, looks up, and finds
 * both the failure and its repair in the same place.
 *
 * The composer stays available beside it. A new message continues the branch
 * this prompt hangs from, so sending is always a valid way forward and this
 * line is never the only exit.
 */
const RECOVERY_ACTION =
  "relative rounded-m1-sm font-medium text-m1-ink-2 underline decoration-m1-line underline-offset-2 transition-colors duration-120 ease-m1-out after:absolute after:-inset-3 after:content-[''] enabled:hover:text-m1-ink enabled:hover:decoration-m1-ink-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas";

export function M1TurnRecovery({
  onRetry,
  onDiscard,
  retryLabel = "Try again",
  retryAriaLabel,
  enter = true
}: {
  onRetry: () => void;
  onDiscard: () => void;
  /** Agent runs say `Try again`; the chat turn says `Retry`. */
  retryLabel?: string;
  /** The accessible name, when the visible verb alone is too short. */
  retryAriaLabel?: string;
  /** False for a stored or reloaded turn: history mount does not animate. */
  enter?: boolean;
}) {
  return (
    <div
      data-testid="m1-turn-recovery"
      className={`${enter ? "m1-enter " : ""}flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-m1-xs leading-5 text-m1-ink-2`}
    >
      <span className="flex items-center gap-1">
        <M1Seal state="failed" size={14} />
        <span>Not sent</span>
      </span>
      <button
        type="button"
        onClick={onRetry}
        aria-label={retryAriaLabel ?? retryLabel}
        className={RECOVERY_ACTION}
      >
        {retryLabel}
      </button>
      <button
        type="button"
        onClick={onDiscard}
        aria-label="Discard last turn"
        className={RECOVERY_ACTION}
      >
        Discard
      </button>
    </div>
  );
}

/**
 * A failed or stopped send is a margin note on the document: one hairline, a
 * status label that hangs beside the seal, the exact reason at reading size,
 * and the two recovery actions. No card, no fill, no shadow.
 *
 * The reading order is the hierarchy: the 11px label says what happened, the
 * 15/24 reason (the body step's own leading) says why, and the actions are the
 * only controls. Retry is the bordered one; Discard stays a ghost so the
 * recovery action is the one that looks pressable. The actions sit 16px apart
 * because each `sm` button carries a 44px hit area that grows 8px per side — an
 * 8px gap would overlap them.
 *
 * The note carries no outer spacing. It is a block a caller places, so the
 * caller's container owns the distance above it: the turn's slot stacks it 16px
 * under the reply it explains, and the transcript's notice column pads it 16px
 * off the end of the transcript.
 */
export function M1FailureNotice({
  title,
  message,
  onRetry,
  onDiscard,
  retryLabel,
  retryRef,
  focusOnMount = false,
  onFocusConsumed
}: {
  title: string;
  message: string;
  onRetry?: () => void;
  onDiscard?: () => void;
  /**
   * The recovery verb. A chat turn says `Retry`; an agent run says `Try again`,
   * because the same prompt is run again rather than the same request repeated.
   * The action keeps the one recovery style either way.
   */
  retryLabel?: string;
  /**
   * The recovery control, for a caller that has to know whether it held focus
   * before the note unmounted. Reading it is the only reason to hold it: the
   * button's behaviour does not change.
   */
  retryRef?: Ref<HTMLButtonElement>;
  /**
   * Puts the keyboard back on the failure after the attempt removed its
   * control. The note is always programmatically focusable; this only asks for
   * the focus on mount.
   */
  focusOnMount?: boolean;
  /** Clears the one-shot focus request, whether or not focus was taken. */
  onFocusConsumed?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onFocusConsumedRef = useRef(onFocusConsumed);
  useEffect(() => {
    onFocusConsumedRef.current = onFocusConsumed;
  });

  // The alert is announced on its own; moving focus is only a convenience for
  // the turn whose Regenerate control just unmounted. Never take it from a
  // composer or another control the reader is already in, and consume the
  // request either way so a later remount cannot steal it.
  useLayoutEffect(() => {
    if (!focusOnMount) return;
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (active === null || active === document.body) ref.current?.focus();
    onFocusConsumedRef.current?.();
  }, [focusOnMount]);

  return (
    <div
      ref={ref}
      // Focusability and the ring are not the one-shot request: clearing the
      // request must not remove tabIndex and blur the note that just took it.
      tabIndex={-1}
      data-testid="m1-turn-error"
      role="alert"
      className="m1-enter flex w-full max-w-[520px] gap-2 border-t border-m1-line pt-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas"
    >
      <span className="flex h-5 shrink-0 items-center">
        <M1Seal state="failed" size={14} />
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-m1-2xs font-medium uppercase leading-5 text-m1-ink-3">{title}</p>
        <p className="break-words text-m1-body leading-6 text-m1-ink-2">{message}</p>
        {onRetry || onDiscard ? (
          <div className="flex flex-wrap items-center gap-4 pt-2">
            {onRetry ? (
              <M1Button
                ref={retryRef}
                type="button"
                variant="secondary"
                size="sm"
                aria-label={retryLabel ?? "Retry last turn"}
                onClick={onRetry}
              >
                {retryLabel ?? "Retry"}
              </M1Button>
            ) : null}
            {onDiscard ? (
              <M1Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Discard last turn"
                onClick={onDiscard}
              >
                Discard
              </M1Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
